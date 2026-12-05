'use strict';

// Unit tests for the per-peer tracking and row-await helpers in DeploymentRecorder:
//   - `recordPeers()` — normalizes the opaque replication-layer per-peer outcomes into
//     a stable `[{node, status, error?, started_at, completed_at}]` shape on the row.
//   - `awaitDeploymentRow()` — peer-side helper that polls the hdb_deployment table
//     until the row arrives via replication, then returns it.
//
// These exercise the table layer via a tiny mock attached to `databases.system` —
// the recorder's `put()` already tolerates a missing table, so we only mock when we
// need to control the `.get()` return value or assert side effects.

const assert = require('node:assert');
const crypto = require('node:crypto');
const { PassThrough, Readable } = require('node:stream');
const { closeSync, ftruncateSync, openSync, writeSync } = require('node:fs');
const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const {
	DeploymentRecorder,
	awaitDeploymentRow,
	readPayloadBlobWithRetry,
	ingestTransactionTimeoutMs,
	DEFAULT_INGEST_TRANSACTION_TIMEOUT_MS,
} = require('#src/components/deploymentRecorder');
const { databases, table } = require('#src/resources/databases');
const { createBlob, saveBlob, decodeFromDatabase, getFilePathForBlob, getFileId } = require('#src/resources/blob');
const { contextStorage } = require('#src/resources/transaction');
const { setTxnExpiration, COMMIT_PHASE_GRACE } = require('#src/resources/DatabaseTransaction');
const envMngr = require('#src/utility/environment/environmentManager');
const { setMainIsWorker, getWorkerIndex } = require('#src/server/threads/manageThreads');
const systemSchema = require('../../json/systemSchema.json');
const { ProgressEmitter } = require('#src/server/serverHelpers/progressEmitter');
const terms = require('#src/utility/hdbTerms');
const { waitFor } = require('../waitFor.js');

const DEPLOYMENT_TABLE = terms.SYSTEM_TABLE_NAMES.DEPLOYMENT_TABLE_NAME;

// Lightweight mock: keeps a Map of rows, exposes get(id) and put(row).
function installMockDeploymentTable() {
	const rows = new Map();
	const mock = {
		rows,
		async get(id) {
			return rows.get(id);
		},
		async put(row) {
			rows.set(row.deployment_id, row);
		},
	};
	if (!databases.system) databases.system = {};
	const prior = databases.system[DEPLOYMENT_TABLE];
	databases.system[DEPLOYMENT_TABLE] = mock;
	return {
		mock,
		restore() {
			databases.system[DEPLOYMENT_TABLE] = prior;
		},
	};
}

describe('DeploymentRecorder.recordPeer', () => {
	let installed;
	beforeEach(() => {
		installed = installMockDeploymentTable();
	});
	afterEach(() => installed?.restore());

	it('normalizes a single-peer success result', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer({ node: 'node-b', status: 'success', started_at: 1000, completed_at: 1500 });
		assert.deepStrictEqual(recorder.row.peer_results, [
			{ node: 'node-b', status: 'success', error: null, started_at: 1000, completed_at: 1500 },
		]);
	});

	it('maps an Error-bearing result to status="failed" with structured error', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer({ node: 'node-c', error: { message: 'install timed out', code: 'ETIMEDOUT' } });
		assert.deepStrictEqual(recorder.row.peer_results, [
			{
				node: 'node-c',
				status: 'failed',
				error: { message: 'install timed out', code: 'ETIMEDOUT' },
				started_at: null,
				completed_at: null,
			},
		]);
	});

	it('treats a string-shaped error as failed and preserves the message', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer({ node: 'node-d', error: 'connection refused' });
		assert.strictEqual(recorder.row.peer_results[0].status, 'failed');
		assert.strictEqual(recorder.row.peer_results[0].error.message, 'connection refused');
	});

	it('captures the replicator { status: "failed", reason } shape, surfacing reason as error.message', async () => {
		// This is the shape replicateOperation's per-peer .catch produces (replicator.ts):
		// the failure detail lives on `reason`, not `error`. Without picking it up the audit
		// row would record a failed peer with no explanation.
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer({ node: 'node-e', status: 'failed', reason: 'Error: peer connection refused' });
		assert.strictEqual(recorder.row.peer_results[0].status, 'failed');
		assert.strictEqual(recorder.row.peer_results[0].error.message, 'Error: peer connection refused');
		assert.ok(!('statusCode' in recorder.row.peer_results[0]));
	});

	it("keeps the status of a peer's error answer from the replicator's failed entry", async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer({ node: 'refuser', status: 'failed', reason: 'Error: ClientError: refused', statusCode: 403 });
		assert.deepStrictEqual(recorder.row.peer_results, [
			{
				node: 'refuser',
				status: 'failed',
				error: { message: 'Error: ClientError: refused', code: undefined },
				started_at: null,
				completed_at: null,
				statusCode: 403,
			},
		]);
		assert.strictEqual(recorder.getFailedPeers()[0].statusCode, 403);
	});

	it("keeps a status only from the replicator's failed entry, and only an integer error status", async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		const entries = [
			{ node: 'success-shape', status: 'success', statusCode: 400 },
			{ node: 'structured-error', error: { message: 'local failure', statusCode: 503 } },
			{ node: 'error-with-status', error: 'answered', statusCode: 400 },
		];
		for (const statusCode of [200, 399, 600, 403.5, '403', Number.NaN, null]) {
			entries.push({ node: `failed-${String(statusCode)}`, status: 'failed', reason: 'Error: odd', statusCode });
		}
		for (const entry of entries) recorder.recordPeer(entry);
		for (const peer of recorder.row.peer_results) assert.ok(!('statusCode' in peer), `${peer.node} kept a status`);
	});

	it('marks a bare { status: "failed" } as failed with a null error', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer({ node: 'node-f', status: 'failed' });
		assert.strictEqual(recorder.row.peer_results[0].status, 'failed');
		assert.strictEqual(recorder.row.peer_results[0].error, null);
	});

	it('falls back to "name"/"hostname" when "node" is missing', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer({ name: 'node-by-name', status: 'success' });
		recorder.recordPeer({ hostname: 'node-by-hostname', status: 'success' });
		assert.strictEqual(recorder.row.peer_results[0].node, 'node-by-name');
		assert.strictEqual(recorder.row.peer_results[1].node, 'node-by-hostname');
	});

	it('preserves primitive entries as stringified raw markers', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer('node-x failed somehow');
		assert.strictEqual(recorder.row.peer_results[0].status, 'unknown');
		assert.strictEqual(recorder.row.peer_results[0].raw, 'node-x failed somehow');
	});

	it('upserts by node name on repeat calls — same peer transitions from pending to success', async () => {
		// The real-time use case: first call recorder.recordPeer({node:'n1', status:'pending'}),
		// then later recordPeer({node:'n1', status:'success'}). Only one entry should
		// exist for 'n1', and it should reflect the latest call.
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer({ node: 'n1', status: 'pending' });
		recorder.recordPeer({ node: 'n2', status: 'pending' });
		assert.strictEqual(recorder.row.peer_results.length, 2);
		recorder.recordPeer({ node: 'n1', status: 'success' });
		assert.strictEqual(recorder.row.peer_results.length, 2, 'no duplicate entry for n1');
		const n1 = recorder.row.peer_results.find((e) => e.node === 'n1');
		assert.strictEqual(n1.status, 'success', 'n1 upserted to latest status');
	});

	it('is a no-op when called after finish()', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		await recorder.finish('success');
		recorder.recordPeer({ node: 'node-late', status: 'success' });
		assert.deepStrictEqual(recorder.row.peer_results, []);
	});

	it('persists via scheduleFlush so the row eventually reflects peer outcomes', async () => {
		// recordPeer mutates in-memory and triggers the coalesced flush — by the time
		// finish() drains pending puts, the persisted row carries peer_results.
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer({ node: 'node-z', status: 'success' });
		await recorder.finish('success');
		const persisted = await installed.mock.get(recorder.deploymentId);
		assert.strictEqual(persisted.peer_results[0].node, 'node-z');
		assert.strictEqual(persisted.peer_results[0].status, 'success');
		assert.strictEqual(persisted.status, 'success');
	});

	it("keeps the origin's comparison of a peer's install fingerprint, and only once one was made", async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		const install = { lockfiles: { 'package-lock.json': 'a'.repeat(64) } };
		recorder.recordPeer({ node: 'compared', install, install_matches: false, install_differs: ['package-lock.json'] });
		recorder.recordPeer({ node: 'wrapped', value: { install }, install_matches: true, install_differs: [] });
		recorder.recordPeer({
			node: 'malformed',
			install: { lockfiles: 'x' },
			install_matches: 'yes',
			install_differs: [3],
		});
		recorder.recordPeer({ node: 'not-compared', install });
		const byNode = Object.fromEntries(recorder.row.peer_results.map((peer) => [peer.node, peer]));
		assert.deepStrictEqual(
			[byNode.compared.install, byNode.compared.install_matches, byNode.compared.install_differs],
			[install, false, ['package-lock.json']]
		);
		assert.deepStrictEqual(byNode.wrapped.install, install);
		assert.deepStrictEqual(
			[byNode.malformed.install, byNode.malformed.install_matches, byNode.malformed.install_differs],
			[null, null, []]
		);
		assert.ok(!('install_matches' in byNode['not-compared']));
	});
});

describe('DeploymentRecorder.recordPeers (bulk wrapper)', () => {
	let installed;
	beforeEach(() => {
		installed = installMockDeploymentTable();
	});
	afterEach(() => installed?.restore());

	it('iterates the input array and upserts each entry', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeers([
			{ node: 'a', status: 'success' },
			{ node: 'b', status: 'success' },
		]);
		assert.strictEqual(recorder.row.peer_results.length, 2);
	});

	it('is idempotent when the same entries arrive via per-peer and aggregate paths', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer({ node: 'a', status: 'success' });
		recorder.recordPeers([{ node: 'a', status: 'success' }]);
		assert.strictEqual(recorder.row.peer_results.length, 1);
	});

	it('is a no-op for non-array inputs (defensive against odd replication shapes)', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeers(undefined);
		recorder.recordPeers(null);
		recorder.recordPeers('not an array');
		recorder.recordPeers({ node: 'object-not-array' });
		assert.deepStrictEqual(recorder.row.peer_results, []);
	});
});

describe('DeploymentRecorder.getFailedPeers', () => {
	let installed;
	beforeEach(() => {
		installed = installMockDeploymentTable();
	});
	afterEach(() => installed?.restore());

	it('returns an empty array when no peers were recorded', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		assert.deepStrictEqual(recorder.getFailedPeers(), []);
	});

	it('returns an empty array when all peers succeeded', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeers([
			{ node: 'a', status: 'success' },
			{ node: 'b', status: 'success' },
		]);
		assert.deepStrictEqual(recorder.getFailedPeers(), []);
	});

	it('returns only the failed entries (status="failed")', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer({ node: 'a', status: 'success' });
		recorder.recordPeer({ node: 'b', error: { message: 'install timed out', code: 'ETIMEDOUT' } });
		recorder.recordPeer({ node: 'c', error: 'connection refused' });
		const failed = recorder.getFailedPeers();
		assert.strictEqual(failed.length, 2);
		assert.deepStrictEqual(
			failed.map((peer) => peer.node),
			['b', 'c']
		);
		assert.strictEqual(failed[0].error.message, 'install timed out');
	});

	it('does not count an uninterpretable primitive entry (status="unknown") as failed', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer('some opaque marker');
		assert.deepStrictEqual(recorder.getFailedPeers(), []);
	});
});

describe('DeploymentRecorder.seal', () => {
	let installed;
	let putLog;
	beforeEach(() => {
		putLog = [];
		const rows = new Map();
		const mock = {
			rows,
			async get(id) {
				return rows.get(id);
			},
			async put(row) {
				putLog.push({ status: row.status, peerCount: (row.peer_results ?? []).length });
				rows.set(row.deployment_id, { ...row, peer_results: [...(row.peer_results ?? [])] });
			},
		};
		if (!databases.system) databases.system = {};
		const prior = databases.system[DEPLOYMENT_TABLE];
		databases.system[DEPLOYMENT_TABLE] = mock;
		installed = {
			mock,
			restore() {
				databases.system[DEPLOYMENT_TABLE] = prior;
			},
		};
	});
	afterEach(() => installed?.restore());

	it('stops persisting intermediate updates once sealed, but finish() writes the terminal state', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		const putsAfterCreate = putLog.length;
		recorder.seal();
		recorder.recordPeer({ node: 'a', status: 'success' });
		recorder.recordPeer({ node: 'b', status: 'success' });
		assert.strictEqual(recorder.row.peer_results.length, 2, 'peer_results accumulate in memory while sealed');
		assert.strictEqual(putLog.length, putsAfterCreate, 'no puts are issued while sealed (pre-finish)');

		await recorder.finish('success');
		const terminal = putLog[putLog.length - 1];
		assert.strictEqual(terminal.status, 'success', 'finish() persists the terminal status');
		assert.strictEqual(terminal.peerCount, 2, 'finish() carries the accumulated peer_results');
		const persisted = await installed.mock.get(recorder.deploymentId);
		assert.strictEqual(persisted.status, 'success');
		assert.strictEqual(persisted.peer_results.length, 2);
	});

	it('does not affect persistence before seal: recordPeer still flushes incrementally', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		const putsAfterCreate = putLog.length;
		recorder.recordPeer({ node: 'a', status: 'success' });
		// scheduleFlush issues the put asynchronously; let it settle.
		await new Promise((resolve) => setImmediate(resolve));
		assert.ok(putLog.length > putsAfterCreate, 'an unsealed recordPeer persists incrementally');
	});
});

describe('DeploymentRecorder.dropPayload', () => {
	let installed;
	beforeEach(() => {
		installed = installMockDeploymentTable();
	});
	afterEach(() => installed?.restore());

	it('nulls the payload_blob and returns the freed size, retaining size/hash metadata', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.row.payload_blob = { fake: true };
		recorder.row.payload_size = 12_345;
		recorder.row.payload_hash = 'abc123';
		const freed = recorder.dropPayload();
		assert.strictEqual(freed, 12_345);
		assert.strictEqual(recorder.row.payload_blob, null, 'blob reference is dropped');
		assert.strictEqual(recorder.row.payload_size, 12_345, 'size metadata is retained');
		assert.strictEqual(recorder.row.payload_hash, 'abc123', 'hash metadata is retained');
	});

	it('is a no-op returning 0 when there is no payload_blob', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		// create() initializes payload_blob to null.
		assert.strictEqual(recorder.dropPayload(), 0);
	});

	it('returns 0 (freed nothing) when payload_size is unknown but still drops the blob', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.row.payload_blob = { fake: true };
		recorder.row.payload_size = null;
		assert.strictEqual(recorder.dropPayload(), 0);
		assert.strictEqual(recorder.row.payload_blob, null);
	});

	it('is a no-op after finish() — leaves the blob reference untouched', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		const blob = { fake: true };
		recorder.row.payload_blob = blob;
		recorder.row.payload_size = 999;
		await recorder.finish('success');
		assert.strictEqual(recorder.dropPayload(), 0);
		assert.strictEqual(recorder.row.payload_blob, blob, 'a finished recorder does not mutate the row');
	});

	it('folds the dropped reference into the single terminal write when sealed', async () => {
		// Mirrors the deploy flow: ingest sets the blob, seal() before replicate, dropPayload()
		// just before finish() so the null lands in finish()'s one put rather than a separate one.
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.row.payload_blob = { fake: true };
		recorder.row.payload_size = 20 * 1024 * 1024;
		recorder.seal();
		const freed = recorder.dropPayload();
		assert.strictEqual(freed, 20 * 1024 * 1024);
		await recorder.finish('success');
		const persisted = await installed.mock.get(recorder.deploymentId);
		assert.strictEqual(persisted.payload_blob, null, 'terminal row has no blob reference');
		assert.strictEqual(persisted.payload_size, 20 * 1024 * 1024, 'terminal row retains the size');
		assert.strictEqual(persisted.status, 'success');
	});
});

describe('awaitDeploymentRow', () => {
	let installed;
	beforeEach(() => {
		installed = installMockDeploymentTable();
	});
	afterEach(() => installed?.restore());

	it('returns the row immediately when it is already present with payload_blob', async () => {
		const row = { deployment_id: 'd1', payload_blob: { fake: true } };
		installed.mock.rows.set('d1', row);
		const result = await awaitDeploymentRow('d1');
		assert.strictEqual(result, row);
	});

	it('skips a row with no payload_blob (still in flight) and resolves once it arrives', async () => {
		const id = 'd2';
		installed.mock.rows.set(id, { deployment_id: id, payload_blob: null });
		// Schedule a delayed write of the blob so the polling loop sees it.
		setTimeout(() => {
			installed.mock.rows.set(id, { deployment_id: id, payload_blob: { fake: true } });
		}, 50);
		const result = await awaitDeploymentRow(id, { timeoutMs: 1000, pollIntervalMs: 25 });
		assert.ok(result.payload_blob);
	});

	it('rejects with a "did not replicate" timeout when the row never arrives within timeoutMs', async () => {
		await assert.rejects(
			() => awaitDeploymentRow('never-arrives', { timeoutMs: 100, pollIntervalMs: 25 }),
			/Timed out after 100ms .*hdb_deployment row 'never-arrives' did not replicate/
		);
	});

	it('rejects with a "payload_blob has not arrived" timeout when the row replicated but its blob has not', async () => {
		// Distinguish the two failure modes: the row is present (replication reached its
		// creation) but payload_blob stays null past the deadline — points at the payload
		// write, not a dead channel.
		const id = 'row-without-blob';
		installed.mock.rows.set(id, { deployment_id: id, payload_blob: null });
		await assert.rejects(
			() => awaitDeploymentRow(id, { timeoutMs: 100, pollIntervalMs: 25 }),
			/Timed out after 100ms .*row 'row-without-blob' replicated but its payload_blob has not arrived/
		);
	});

	it('throws if the deployment table is missing entirely (not yet provisioned)', async () => {
		delete databases.system[DEPLOYMENT_TABLE];
		await assert.rejects(() => awaitDeploymentRow('d3'), /Deployment tracking is not initialized on this node/);
	});

	it('coerces a numeric-string timeoutMs so the deadline is real (not string concatenation)', async () => {
		// `deployment_timeout` can reach awaitDeploymentRow as a string (validateBySchema
		// discards Joi's coerced value). Date.now() + "120" would concatenate into a
		// far-future deadline that never times out; the coercion must keep it numeric so this
		// rejects in ~120ms rather than hanging.
		const before = Date.now();
		await assert.rejects(
			() => awaitDeploymentRow('string-timeout', { timeoutMs: '120', pollIntervalMs: 25 }),
			/Timed out after 120ms/
		);
		assert.ok(Date.now() - before < 5000, 'a string timeoutMs must not balloon the deadline');
	});

	it('falls back to a real deadline when timeoutMs is non-numeric (no NaN infinite loop)', async () => {
		// Number('soon') is NaN; a NaN deadline would make `remaining <= 0` always false and
		// loop forever. The guard must fall back to the default, so polling for an
		// already-present row still resolves immediately.
		const row = { deployment_id: 'nan-timeout', payload_blob: { fake: true } };
		installed.mock.rows.set('nan-timeout', row);
		const result = await awaitDeploymentRow('nan-timeout', { timeoutMs: 'soon' });
		assert.strictEqual(result, row);
	});

	it('polls at least once when timeoutMs is 0 — returns an already-present row', async () => {
		const row = { deployment_id: 'zero-present', payload_blob: { fake: true } };
		installed.mock.rows.set('zero-present', row);
		const result = await awaitDeploymentRow('zero-present', { timeoutMs: 0 });
		assert.strictEqual(result, row, 'a 0 timeout must still perform a single lookup');
	});

	it('polls once then times out when timeoutMs is 0 and the row is absent', async () => {
		await assert.rejects(() => awaitDeploymentRow('zero-absent', { timeoutMs: 0 }), /Timed out after 0ms/);
	});
});

describe('ingestTransactionTimeoutMs', () => {
	// Regression guard: `deployment_timeout` also drives the peer-side row/blob wait
	// (awaitDeploymentRow, above), where 0 means "poll once, don't wait" — a value that must
	// never also apply to the origin's own payload-ingest write transaction, or a caller
	// requesting fast-fail peer polling would silently abort a healthy large upload at 0ms.
	it('floors 0 up to the default instead of passing it through', () => {
		assert.strictEqual(ingestTransactionTimeoutMs(0), DEFAULT_INGEST_TRANSACTION_TIMEOUT_MS);
	});

	it('floors a small explicit value up to the default', () => {
		assert.strictEqual(ingestTransactionTimeoutMs(5000), DEFAULT_INGEST_TRANSACTION_TIMEOUT_MS);
	});

	it('honors an explicit value above the default', () => {
		const large = DEFAULT_INGEST_TRANSACTION_TIMEOUT_MS * 3;
		assert.strictEqual(ingestTransactionTimeoutMs(large), large);
	});

	it('falls back to the default when unset', () => {
		assert.strictEqual(ingestTransactionTimeoutMs(undefined), DEFAULT_INGEST_TRANSACTION_TIMEOUT_MS);
	});

	it('falls back to the default for a non-numeric value', () => {
		assert.strictEqual(ingestTransactionTimeoutMs('not-a-number'), DEFAULT_INGEST_TRANSACTION_TIMEOUT_MS);
	});

	it('falls back to the default for a negative value', () => {
		assert.strictEqual(ingestTransactionTimeoutMs(-1), DEFAULT_INGEST_TRANSACTION_TIMEOUT_MS);
	});
});

describe('DeploymentRecorder.ingestPayload transaction context', () => {
	it('preserves audit context while isolating the transaction timeout budget', async () => {
		const configuredBudget = DEFAULT_INGEST_TRANSACTION_TIMEOUT_MS * 2;
		const ambientTransaction = { marker: 'ambient' };
		const user = { username: 'deploy-user' };
		const session = { id: 'session' };
		const signal = new AbortController().signal;
		const ambientContext = {
			user,
			originatingOperation: 'deploy_component',
			session,
			signal,
			transaction: ambientTransaction,
			isExplicit: true,
			authorize: true,
			timestamp: 42,
			sourceApply: true,
			replicatedConfirmation: 2,
		};
		let ingestContext;
		const writeContexts = [];
		const installed = installMockDeploymentTable();
		installed.mock.put = async (row) => {
			const context = contextStorage.getStore();
			const writeContext = {
				...context,
				transactionTimeoutBudget: context?.transaction?.timeoutBudget,
			};
			writeContexts.push(writeContext);
			if (row.payload_blob) {
				ingestContext = writeContext;
			}
			installed.mock.rows.set(row.deployment_id, row);
		};

		try {
			await contextStorage.run(ambientContext, async () => {
				const recorder = await DeploymentRecorder.create({ project: 'p', ingestTimeoutMs: configuredBudget });
				await recorder.ingestPayload(Buffer.from('payload'));
			});
		} finally {
			installed.restore();
		}

		assert.ok(ingestContext);
		assert.strictEqual(ingestContext.user, user);
		assert.strictEqual(ingestContext.originatingOperation, 'deploy_component');
		assert.strictEqual(ingestContext.session, session);
		// Not forwarded: a disconnecting deploy client must not poison the tracking writes.
		assert.strictEqual(ingestContext.signal, undefined);
		assert.ok(ingestContext.transaction);
		assert.notStrictEqual(ingestContext.transaction, ambientTransaction);
		assert.strictEqual(ingestContext.transactionTimeoutBudget, ingestTransactionTimeoutMs(configuredBudget));
		assert.strictEqual(ingestContext.isExplicit, undefined);
		assert.strictEqual(ingestContext.authorize, undefined);
		assert.strictEqual(ingestContext.timestamp, undefined);
		assert.strictEqual(ingestContext.sourceApply, undefined);
		assert.strictEqual(ingestContext.replicatedConfirmation, undefined);
		assert.strictEqual(ambientContext.transaction, ambientTransaction);
		assert.strictEqual(ambientTransaction.timeoutBudget, undefined);
		assert.strictEqual(writeContexts.length, 2);
		assert.strictEqual(writeContexts[0].transactionTimeoutBudget, 0);
		assert.ok(writeContexts.every((context) => context.transaction));
		assert.notStrictEqual(writeContexts[0].transaction, writeContexts[1].transaction);
		assert.ok(writeContexts.every((context) => context.transaction !== ambientTransaction));
	});

	it('defers progress flushes until the payload-ingest write settles', async () => {
		const emitter = new ProgressEmitter();
		let releaseFlush;
		const flushGate = new Promise((resolve) => (releaseFlush = resolve));
		let releaseIngest;
		const ingestGate = new Promise((resolve) => (releaseIngest = resolve));
		let putCalls = 0;
		const installed = installMockDeploymentTable();
		installed.mock.put = async (row) => {
			putCalls++;
			if (putCalls === 2) await flushGate;
			if (putCalls === 3 && row.payload_blob) await ingestGate;
			installed.mock.rows.set(row.deployment_id, row);
		};

		let recorder;
		try {
			recorder = await DeploymentRecorder.create({ project: 'p', emitter });
			emitter.emit('phase', { phase: 'preparing', status: 'start' });
			await waitFor(() => putCalls === 2);
			const ingest = recorder.ingestPayload(Buffer.from('payload'));
			assert.strictEqual(putCalls, 2);
			releaseFlush();
			await waitFor(() => putCalls === 3);
			emitter.emit('phase', { phase: 'uploading', status: 'start' });
			assert.strictEqual(putCalls, 3);
			releaseIngest();
			await ingest;
			await waitFor(() => putCalls === 4);
		} finally {
			releaseFlush?.();
			releaseIngest?.();
			await recorder?.finish('failed');
			installed.restore();
		}
	});
});

describe('DeploymentRecorder.ingestPayload streaming source', () => {
	// The commit gate under test lives in the real write path (startPreCommitBlobsForRecord holds
	// the commit until the file-backed blob is durable), so this needs a real table, shaped like
	// hdb_deployment, rather than the Map mock above.
	const TICK_MS = 20;
	const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';
	let IngestTable;
	let mainWasWorker;

	before(() => {
		mainWasWorker = getWorkerIndex() === 0;
		testUtils.setupTestDBPath();
		setMainIsWorker(true);
		IngestTable = table({
			table: 'DeploymentIngestStream',
			database: 'test',
			attributes: systemSchema[DEPLOYMENT_TABLE].attributes.map(({ attribute, name = attribute }) =>
				name === systemSchema[DEPLOYMENT_TABLE].hash_attribute ? { name, isPrimaryKey: true } : { name }
			),
		});
	});
	after(() => {
		if (mainWasWorker !== undefined) setMainIsWorker(mainWasWorker);
	});

	function installRealDeploymentTable() {
		const writes = [];
		if (!databases.system) databases.system = {};
		const prior = databases.system[DEPLOYMENT_TABLE];
		databases.system[DEPLOYMENT_TABLE] = {
			get: (id) => IngestTable.get(id),
			put(row) {
				const context = contextStorage.getStore();
				writes.push({
					context,
					transaction: context?.transaction,
					timeoutBudget: context?.transaction?.timeoutBudget,
					hasBlob: row.payload_blob != null,
				});
				return IngestTable.put(row);
			},
		};
		return {
			writes,
			restore() {
				databases.system[DEPLOYMENT_TABLE] = prior;
			},
		};
	}

	it('streams into a file-backed blob in its own transaction, under the ingest budget, past the generic open limit', async function () {
		this.timeout(20_000);
		const configuredBudget = DEFAULT_INGEST_TRANSACTION_TIMEOUT_MS * 2;
		const chunks = [crypto.randomBytes(64 * 1024), crypto.randomBytes(64 * 1024), 'trailing string chunk'];
		const expected = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
		const source = new PassThrough();
		const ambientTransaction = { marker: 'ambient' };
		const ambientContext = { user: { username: 'deploy-user' }, transaction: ambientTransaction };
		const installed = installRealDeploymentTable();
		const priorExpiration = envMngr.get(terms.CONFIG_PARAMS.STORAGE_MAXTRANSACTIONOPENTIME) ?? 30000;
		let recorder;
		let ingest;
		try {
			recorder = await contextStorage.run(ambientContext, () =>
				DeploymentRecorder.create({ project: 'p', ingestTimeoutMs: configuredBudget })
			);
			setTxnExpiration(TICK_MS);
			source.write(chunks[0]);
			ingest = contextStorage.run(ambientContext, () => recorder.ingestPayload(source));
			let ingestError;
			ingest.catch((error) => (ingestError = error));
			await waitFor(() => installed.writes.some((write) => write.hasBlob) || ingestError);
			const blobWrite = installed.writes.find((write) => write.hasBlob);
			assert.ok(blobWrite, `ingest failed before its write: ${ingestError?.message}`);
			assert.ok(blobWrite.transaction);
			// Identity checks as booleans: a failing assert would otherwise inspect a whole Harper transaction.
			assert.ok(blobWrite.context !== ambientContext, 'ingest write ran in the caller context');
			assert.ok(blobWrite.transaction !== ambientTransaction, 'ingest write joined the caller transaction');
			assert.ok(
				blobWrite.transaction !== installed.writes[0].transaction,
				'ingest write reused the create transaction'
			);
			assert.strictEqual(blobWrite.timeoutBudget, ingestTransactionTimeoutMs(configuredBudget));
			assert.strictEqual(blobWrite.context.user, ambientContext.user);
			// TODO(harper#2057): the budget does not reach LMDB's chained transaction, so the monitor
			// check below is RocksDB-only.
			if (!isLMDB) {
				// Without the budget, the countdown plus the commit-phase grace (each spare re-arms one
				// tick) aborts the write in about 2 * COMMIT_PHASE_GRACE + 2 monitor ticks.
				const ingestTransaction = blobWrite.transaction;
				const armedTimeout = ingestTransaction.timeout;
				await waitFor(
					() =>
						ingestTransaction.timedOut ||
						armedTimeout - ingestTransaction.timeout >= (2 * COMMIT_PHASE_GRACE + 4) * TICK_MS,
					{
						timeout: 15_000,
						message: () => `the monitor did not tick the ingest transaction (timeout ${ingestTransaction.timeout}ms)`,
					}
				);
				assert.ok(!ingestTransaction.timedOut, 'the monitor aborted the ingest write at the generic open limit');
			}
			assert.strictEqual(ingestError, undefined);
			source.write(chunks[1]);
			source.end(chunks[2]);
			await ingest;
		} finally {
			// A failed assertion leaves the ingest mid-stream; its cleanup put must land in this
			// fixture, not in whatever table restore() puts back.
			if (!source.writableEnded) source.destroy();
			await ingest?.catch(() => {});
			setTxnExpiration(priorExpiration);
			installed.restore();
		}

		const ingestWrites = installed.writes.slice(1);
		assert.strictEqual(ingestWrites.length, 2);
		for (const write of ingestWrites) {
			assert.strictEqual(write.timeoutBudget, ingestTransactionTimeoutMs(configuredBudget));
			assert.ok(write.transaction !== ambientTransaction, 'ingest write joined the caller transaction');
		}
		assert.ok(ingestWrites[0].transaction !== ingestWrites[1].transaction, 'ingest writes shared a transaction');
		assert.strictEqual(installed.writes[0].timeoutBudget, 0);
		assert.strictEqual(ambientTransaction.timeoutBudget, undefined);

		const expectedHash = crypto.createHash('sha256').update(expected).digest('hex');
		assert.strictEqual(recorder.row.payload_hash, expectedHash);
		assert.strictEqual(recorder.row.payload_size, expected.length);
		const stored = await IngestTable.get(recorder.deploymentId);
		assert.strictEqual(stored.payload_hash, expectedHash);
		assert.strictEqual(stored.payload_size, expected.length);
		assert.ok(Buffer.from(await stored.payload_blob.bytes()).equals(expected));
	});
});

describe('readPayloadBlobWithRetry', () => {
	// Mirrors what resources/blob.ts's stream() rejects a ReadableStream with: an Error carrying
	// a `statusCode` (503 = BLOB_UNAVAILABLE_STATUS/retryable, 500 = corrupt/permanent).
	function statusCodeStream(statusCode, message) {
		return new ReadableStream({
			start(controller) {
				const error = new Error(message ?? `stream failed with ${statusCode}`);
				error.statusCode = statusCode;
				controller.error(error);
			},
		});
	}

	function successStream(content) {
		return new ReadableStream({
			start(controller) {
				controller.enqueue(Buffer.from(content));
				controller.close();
			},
		});
	}

	// A stream that delivers one chunk, then errors on the NEXT pull — used to prove a
	// mid-stream 503 (bytes already forwarded) is NOT retried, unlike a 503 before any chunk
	// arrives. Enqueuing and erroring within the same `start()` call doesn't model this: per
	// the streams spec, controller.error() resets the internal queue, so a chunk enqueued and
	// then errored in the same synchronous turn is discarded before a reader ever sees it.
	// Splitting across two `pull()` calls forces the first chunk to actually be read out (and
	// forwarded) before the stall.
	function partialThenErrorStream(statusCode, message) {
		let pulled = false;
		return new ReadableStream({
			pull(controller) {
				if (!pulled) {
					pulled = true;
					controller.enqueue(Buffer.from('partial-'));
					return;
				}
				const error = new Error(message ?? `stream failed with ${statusCode}`);
				error.statusCode = statusCode;
				controller.error(error);
			},
		});
	}

	function pullSequenceStream(steps) {
		let step = 0;
		return new ReadableStream({
			pull(controller) {
				const next = steps[step++];
				if (next instanceof Error) controller.error(next);
				else if (next === undefined) controller.close();
				else controller.enqueue(next);
			},
		});
	}

	function unavailableError(message) {
		return Object.assign(new Error(message), { statusCode: 503 });
	}

	async function readAll(stream) {
		const chunks = [];
		for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		return Buffer.concat(chunks);
	}

	it('retries a 503 and resolves with the content once a later attempt succeeds', async () => {
		let attempts = 0;
		const streamFactory = () => {
			attempts++;
			return attempts < 3 ? statusCodeStream(503) : successStream('tarball-bytes');
		};
		const stream = readPayloadBlobWithRetry(streamFactory, { timeoutMs: 5000, initialBackoffMs: 5, maxBackoffMs: 5 });
		const result = await readAll(stream);
		assert.strictEqual(attempts, 3, 'retried twice before the third attempt succeeded');
		assert.strictEqual(result.toString(), 'tarball-bytes');
	});

	it('rejects with the original stall error once the timeout budget is exhausted on repeated 503s', async () => {
		let attempts = 0;
		const streamFactory = () => {
			attempts++;
			return statusCodeStream(503, 'Blob read stalled: no further data is arriving');
		};
		const stream = readPayloadBlobWithRetry(streamFactory, { timeoutMs: 30, initialBackoffMs: 10, maxBackoffMs: 10 });
		await assert.rejects(() => readAll(stream), /Blob read stalled: no further data is arriving/);
		assert.ok(attempts >= 2, 'made at least one retry attempt before the budget ran out');
	});

	it('does not retry a 500 (permanent/corrupt) error — fails on the first attempt', async () => {
		let attempts = 0;
		const streamFactory = () => {
			attempts++;
			return statusCodeStream(500, 'Blob is corrupt');
		};
		const stream = readPayloadBlobWithRetry(streamFactory, { timeoutMs: 5000, initialBackoffMs: 5, maxBackoffMs: 5 });
		await assert.rejects(() => readAll(stream), /Blob is corrupt/);
		assert.strictEqual(attempts, 1, 'a non-retryable status must not be retried');
	});

	it('does not retry an error with no statusCode at all', async () => {
		let attempts = 0;
		const streamFactory = () => {
			attempts++;
			return new ReadableStream({
				start(controller) {
					controller.error(new Error('unexpected failure'));
				},
			});
		};
		const stream = readPayloadBlobWithRetry(streamFactory, { timeoutMs: 5000, initialBackoffMs: 5, maxBackoffMs: 5 });
		await assert.rejects(() => readAll(stream), /unexpected failure/);
		assert.strictEqual(attempts, 1);
	});

	it('does not retry a 503 once a chunk has already reached the consumer — avoids duplicating forwarded bytes', async () => {
		let attempts = 0;
		const streamFactory = () => {
			attempts++;
			return partialThenErrorStream(503, 'stalled mid-stream');
		};
		const stream = readPayloadBlobWithRetry(streamFactory, { timeoutMs: 5000, initialBackoffMs: 5, maxBackoffMs: 5 });
		await assert.rejects(() => readAll(stream), /stalled mid-stream/);
		assert.strictEqual(attempts, 1, 'a stall after partial content must not be retried');
	});

	for (const [kind, emptyChunk] of [
		['Buffer', () => Buffer.alloc(0)],
		['Uint8Array', () => new Uint8Array(0)],
	]) {
		it(`retries a 503 that follows only a zero-length ${kind} chunk, and forwards no empty chunk`, async () => {
			let attempts = 0;
			const streamFactory = () => {
				attempts++;
				return attempts === 1
					? pullSequenceStream([emptyChunk(), unavailableError('stalled with 0 bytes readable')])
					: pullSequenceStream([emptyChunk(), Buffer.from('tarball-bytes')]);
			};
			const forwarded = [];
			const stream = readPayloadBlobWithRetry(streamFactory, { timeoutMs: 5000, initialBackoffMs: 5, maxBackoffMs: 5 });
			for await (const chunk of stream) forwarded.push(chunk);
			assert.strictEqual(attempts, 2, 'a zero-length chunk is not content, so the 503 is retried');
			assert.deepStrictEqual(
				forwarded.map((chunk) => Buffer.from(chunk).toString()),
				['tarball-bytes']
			);
		});
	}

	it('stops reading a source of only zero-length chunks once the consumer destroys the stream', async () => {
		let cancelled = false;
		const streamFactory = () =>
			new ReadableStream({
				pull(controller) {
					controller.enqueue(new Uint8Array(0));
					return new Promise((resolve) => setTimeout(resolve, 1));
				},
				cancel() {
					cancelled = true;
				},
			});
		const stream = readPayloadBlobWithRetry(streamFactory, { timeoutMs: 5000 });
		stream.resume();
		await new Promise((resolve) => setTimeout(resolve, 20));
		stream.destroy();
		await waitFor(() => cancelled, { timeout: 1000, message: 'the source was never cancelled after destroy()' });
	});

	it('does not retry a 503 after content, even when zero-length chunks surround it', async () => {
		let attempts = 0;
		const streamFactory = () => {
			attempts++;
			return pullSequenceStream([
				Buffer.alloc(0),
				Buffer.from('partial-'),
				Buffer.alloc(0),
				unavailableError('stalled mid-stream'),
			]);
		};
		const stream = readPayloadBlobWithRetry(streamFactory, { timeoutMs: 5000, initialBackoffMs: 5, maxBackoffMs: 5 });
		await assert.rejects(() => readAll(stream), /stalled mid-stream/);
		assert.strictEqual(attempts, 1);
	});

	describe('over a real file-backed blob', () => {
		const HEADER_SIZE = 8;
		let StallTable;
		let mainWasWorker;

		before(() => {
			mainWasWorker = getWorkerIndex() === 0;
			testUtils.setupTestDBPath();
			setMainIsWorker(true);
			StallTable = table({
				table: 'DeploymentPayloadStall',
				database: 'test',
				attributes: [
					{ name: 'id', isPrimaryKey: true },
					{ name: 'payload', type: 'Blob' },
				],
			});
		});
		after(() => {
			if (mainWasWorker !== undefined) setMainIsWorker(mainWasWorker);
		});

		it('retries a blob holding only its header until the content lands', async () => {
			const store = StallTable.primaryStore.rootStore;
			const payload = crypto.randomBytes(300_000);
			const blob = createBlob(Readable.from([payload]), { size: payload.length });
			await decodeFromDatabase(() => saveBlob(blob).saving, store);
			const filePath = getFilePathForBlob(blob);
			const lockKey = getFileId(blob) + ':blob';
			assert.ok(store.tryLock(lockKey), 'the test must hold the blob write lock');
			const fd = openSync(filePath, 'r+');
			let landed = false;
			const landContent = () => {
				if (landed) return;
				landed = true;
				try {
					writeSync(fd, payload, 0, payload.length, HEADER_SIZE);
				} finally {
					closeSync(fd);
					store.unlock(lockKey);
				}
			};
			try {
				ftruncateSync(fd, HEADER_SIZE);
				envMngr.setProperty(terms.CONFIG_PARAMS.STORAGE_BLOBREADTIMEOUT, '150');
				let attempts = 0;
				const streamFactory = () => {
					attempts++;
					// Only after the first read has stalled out, so success requires a retry.
					if (attempts === 2) landContent();
					return blob.stream();
				};
				const stream = readPayloadBlobWithRetry(streamFactory, {
					timeoutMs: 5000,
					initialBackoffMs: 10,
					maxBackoffMs: 10,
				});
				const result = await readAll(stream);
				assert.strictEqual(attempts, 2);
				assert.ok(result.equals(payload), 'the retried read delivers the whole payload exactly once');
			} finally {
				landContent();
				envMngr.setProperty(terms.CONFIG_PARAMS.STORAGE_BLOBREADTIMEOUT, undefined);
			}
		});
	});

	it('succeeds on the first attempt without waiting when the stream is healthy', async () => {
		let attempts = 0;
		const streamFactory = () => {
			attempts++;
			return successStream('ok');
		};
		const before = Date.now();
		const stream = readPayloadBlobWithRetry(streamFactory, { timeoutMs: 5000 });
		const result = await readAll(stream);
		assert.strictEqual(attempts, 1);
		assert.strictEqual(result.toString(), 'ok');
		assert.ok(Date.now() - before < 500, 'a healthy first read must not incur backoff delay');
	});

	it('forwards chunks without buffering the whole payload — large payloads stream through', async () => {
		// Regression guard for a full-buffering design: with a multi-chunk stream, the wrapper
		// must yield each chunk as it arrives rather than collecting them all before returning
		// anything.
		const streamFactory = () =>
			new ReadableStream({
				start(controller) {
					controller.enqueue(Buffer.from('chunk-1-'));
					controller.enqueue(Buffer.from('chunk-2'));
					controller.close();
				},
			});
		const stream = readPayloadBlobWithRetry(streamFactory, { timeoutMs: 5000 });
		const iterator = stream[Symbol.asyncIterator]();
		const first = await iterator.next();
		assert.strictEqual(Buffer.from(first.value).toString(), 'chunk-1-', 'first chunk is forwarded on its own');
		const second = await iterator.next();
		assert.strictEqual(Buffer.from(second.value).toString(), 'chunk-2');
		const done = await iterator.next();
		assert.strictEqual(done.done, true);
	});

	it('is pull-based — reading one chunk does not drain a large source ahead of consumer demand', async () => {
		// Regression guard for the eager-drain bug: a `for await` loop that enqueues into a
		// Web ReadableStream without checking `desiredSize` keeps pulling from the source as
		// fast as it can, regardless of whether the consumer has read anything yet — defeating
		// the whole no-buffering design for a multi-GB payload. Readable.from()'s pull protocol
		// only resumes the generator when the consumer asks for more, so the source must not be
		// anywhere near drained after the consumer has read just one chunk.
		const TOTAL_CHUNKS = 5000;
		let innerPulls = 0;
		const streamFactory = () =>
			new ReadableStream({
				pull(controller) {
					innerPulls++;
					if (innerPulls > TOTAL_CHUNKS) {
						controller.close();
						return;
					}
					controller.enqueue(Buffer.from(`chunk-${innerPulls}`));
				},
			});
		const stream = readPayloadBlobWithRetry(streamFactory, { timeoutMs: 5000 });
		const iterator = stream[Symbol.asyncIterator]();
		const first = await iterator.next();
		assert.strictEqual(Buffer.from(first.value).toString(), 'chunk-1');
		assert.ok(
			innerPulls < TOTAL_CHUNKS / 2,
			`must not eagerly drain the source before the consumer asks for more (pulled ${innerPulls}/${TOTAL_CHUNKS} after reading just one chunk)`
		);
	});

	it('performs a single check (no retry loop) when timeoutMs is 0', async () => {
		let attempts = 0;
		const streamFactory = () => {
			attempts++;
			return statusCodeStream(503, 'stalled');
		};
		const stream = readPayloadBlobWithRetry(streamFactory, { timeoutMs: 0 });
		await assert.rejects(() => readAll(stream), /stalled/);
		assert.strictEqual(attempts, 1, 'a 0 timeout must not retry at all');
	});

	it('bounds retries after the consumer destroys the stream — does not retry toward the full timeout budget', async () => {
		let attempts = 0;
		const streamFactory = () => {
			attempts++;
			return statusCodeStream(503);
		};
		const stream = readPayloadBlobWithRetry(streamFactory, {
			timeoutMs: 10_000,
			initialBackoffMs: 20,
			maxBackoffMs: 20,
		});
		stream.resume(); // start consuming so the generator actually runs
		await new Promise((resolve) => setTimeout(resolve, 50)); // let the first attempt fail and enter backoff
		stream.destroy();
		// destroy() only takes effect at the generator's next suspension point, not
		// immediately, so some further attempts can still land in a short window — but they
		// must stabilize well before the full 10s budget, not keep retrying toward it.
		await new Promise((resolve) => setTimeout(resolve, 300));
		const attemptsAfterGracePeriod = attempts;
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.strictEqual(
			attempts,
			attemptsAfterGracePeriod,
			'retries must stop within a bounded window after destroy(), not continue toward the full timeout budget'
		);
	});
});

describe('DeploymentRecorder.finish (harper#3062)', () => {
	let installed;
	beforeEach(() => {
		installed = installMockDeploymentTable();
	});
	afterEach(() => installed?.restore());

	it('ends the deploy without sending an internal event through its emitter or into event_log', async () => {
		const emitter = new ProgressEmitter();
		const seen = [];
		emitter.subscribe((event) => seen.push(event.event));
		const recorder = await DeploymentRecorder.create({ project: 'p', emitter });
		emitter.emit('phase', { phase: 'prepare', status: 'start' });
		emitter.emit('phase', { phase: 'success', status: 'done' });
		await recorder.finish('success');

		assert.deepStrictEqual(seen, ['phase', 'phase']);
		const persisted = await installed.mock.get(recorder.deploymentId);
		assert.deepStrictEqual(
			persisted.event_log.map((entry) => entry.event),
			['phase', 'phase']
		);
	});
});

describe("a rolling deploy's own terminal write (harper#3060)", () => {
	let installed;
	beforeEach(() => {
		installed = installMockDeploymentTable();
	});
	afterEach(() => installed?.restore());

	it('keeps what the activation job already recorded rather than replacing it with its in-memory row', async () => {
		const recorder = await DeploymentRecorder.create({ project: 'p' });
		recorder.recordPeer({ node: 'peer-a', status: 'success' });
		recorder.seal();
		const activation = { activated: false, certification: null, message: null, error: 'rejected', completed_at: 5 };
		installed.mock.rows.set(recorder.deploymentId, {
			...recorder.row,
			status: 'partial',
			completed_at: 10,
			error: { message: 'Not activated on 1 of 1 peer node(s): peer-a (rejected)', nodes: ['peer-a'] },
			peer_results: [{ node: 'peer-a', status: 'success', error: null, activation }],
			event_log: [{ t: 5, event: 'peer_activation', data: { node: 'peer-a', error: 'rejected' } }],
		});
		await recorder.finish('rolling_out');
		const stored = installed.mock.rows.get(recorder.deploymentId);
		assert.strictEqual(stored.status, 'partial');
		assert.deepStrictEqual(stored.error.nodes, ['peer-a']);
		assert.deepStrictEqual(stored.peer_results[0].activation, activation);
		assert.ok(stored.event_log.some((entry) => entry.event === 'peer_activation'));
	});

	it("holds the row's lock across its read and write, so a job write cannot land between them", async () => {
		const { recordPeerActivation, rolloutTiming } = require('#src/components/deploymentRecorder');
		const writeSpacingMs = rolloutTiming.writeSpacingMs;
		rolloutTiming.writeSpacingMs = 0;
		try {
			const recorder = await DeploymentRecorder.create({ project: 'p' });
			recorder.recordPeer({ node: 'peer-a', status: 'success' });
			recorder.seal();
			// The job's wait for this write is over, as after its bound ran out.
			installed.mock.rows.set(recorder.deploymentId, { ...recorder.row, status: 'rolling_out' });
			let holder = Promise.resolve();
			installed.mock.lock = async (_id, options) => {
				assert.strictEqual(options.hold, true);
				assert.strictEqual(options.scope, 'node');
				const previous = holder;
				let release;
				holder = new Promise((resolve) => (release = resolve));
				await previous;
				return { unlock: async () => release() };
			};
			const get = installed.mock.get;
			let jobWrite;
			installed.mock.get = async (id) => {
				const row = await get(id);
				if (!jobWrite) {
					// The job records a peer while the origin has read the row and not yet written it back.
					jobWrite = recordPeerActivation(id, { node: 'peer-a', certification: 'certified' });
					await Promise.race([jobWrite, new Promise((resolve) => setTimeout(resolve, 200))]);
				}
				return row;
			};
			await recorder.finish('rolling_out');
			await jobWrite;
			const stored = installed.mock.rows.get(recorder.deploymentId);
			assert.strictEqual(stored.peer_results[0].activation?.activated, true);
		} finally {
			rolloutTiming.writeSpacingMs = writeSpacingMs;
		}
	});
});

describe('ending a rolling deploy record whose activation job was interrupted (harper#3060)', () => {
	const { settleInterruptedRollouts } = require('#src/components/deploymentRecorder');
	const { hostname } = require('node:os');
	const JOB_TABLE = terms.SYSTEM_TABLE_NAMES.JOB_TABLE_NAME;
	let installed;
	let priorJobs;
	let jobs;
	beforeEach(() => {
		installed = installMockDeploymentTable();
		installed.mock.search = async function* (conditions) {
			for (const row of installed.mock.rows.values()) {
				if (conditions.every(({ attribute, value }) => row[attribute] === value)) yield row;
			}
		};
		jobs = new Map();
		priorJobs = databases.system[JOB_TABLE];
		databases.system[JOB_TABLE] = { get: async (id) => jobs.get(id) };
	});
	afterEach(() => {
		installed?.restore();
		if (databases.system) databases.system[JOB_TABLE] = priorJobs;
	});

	const rollout = (id, jobStatus, peers, extra = {}) => {
		jobs.set(`job-${id}`, { id: `job-${id}`, status: jobStatus });
		installed.mock.rows.set(id, {
			deployment_id: id,
			status: 'rolling_out',
			origin_node: hostname(),
			restart_job_id: `job-${id}`,
			peer_results: peers,
			...extra,
		});
	};
	const took = (node) => ({ node, activation: { activated: true } });

	it('ends each record its interrupted job left, and leaves a running job and another node alone', async () => {
		rollout('interrupted', 'ERROR', [took('a'), { node: 'b' }]);
		rollout('finished', 'COMPLETE', [took('a'), took('b')]);
		rollout('running', 'IN_PROGRESS', [took('a'), { node: 'b' }]);
		rollout('elsewhere', 'ERROR', [{ node: 'b' }], { origin_node: 'another-node' });

		assert.strictEqual(await settleInterruptedRollouts(), 2);
		const rows = installed.mock.rows;
		assert.strictEqual(rows.get('interrupted').status, 'partial');
		assert.deepStrictEqual(rows.get('interrupted').error.nodes, ['b']);
		assert.match(rows.get('interrupted').error.message, /job-interrupted ended without finishing this record/);
		assert.strictEqual(rows.get('finished').status, 'success');
		assert.strictEqual(rows.get('running').status, 'rolling_out');
		assert.strictEqual(rows.get('elsewhere').status, 'rolling_out');
	});

	it("recovers each peer's outcome from the job's own record when its writes to the row were lost", async () => {
		const took = (node) => ({ node, certification: 'certified' });
		rollout('completed', 'COMPLETE', [took('a'), { node: 'b' }]);
		jobs.get('job-completed').result = { activated: [took('a'), took('b')] };
		rollout('unpublished', 'ERROR', [{ node: 'a' }, { node: 'b' }]);
		jobs.get('job-unpublished').message = { error: 'disk full', activated: [took('a'), took('b')] };
		rollout('rejected', 'ERROR', [{ node: 'a' }, { node: 'b' }]);
		jobs.get('job-rejected').message = { error: 'rejected', activated: [took('a'), { node: 'b', error: 'rejected' }] };

		assert.strictEqual(await settleInterruptedRollouts(), 3);
		const rows = installed.mock.rows;
		assert.strictEqual(rows.get('completed').status, 'success');
		assert.strictEqual(rows.get('completed').peer_results[1].activation.activated, true);
		assert.strictEqual(rows.get('unpublished').status, 'success');
		assert.strictEqual(rows.get('rejected').status, 'partial');
		assert.deepStrictEqual(rows.get('rejected').error.nodes, ['b']);
	});
});

describe("the rollout row's lock on the system table (harper#3060)", () => {
	const { recordPeerActivation, rolloutTiming } = require('#src/components/deploymentRecorder');
	const ID = '33333333-3333-3333-3333-333333333333';
	let table;
	let writeSpacingMs;
	before(async () => {
		await testUtils.ensureSystemTables();
		table = databases.system[DEPLOYMENT_TABLE];
		writeSpacingMs = rolloutTiming.writeSpacingMs;
		rolloutTiming.writeSpacingMs = 0;
	});
	after(async () => {
		rolloutTiming.writeSpacingMs = writeSpacingMs;
		await table?.delete(ID);
	});

	it("makes the job's write wait while another writer holds the row", async function () {
		if (process.env.HARPER_STORAGE_ENGINE === 'lmdb') this.skip(); // LMDB has no record locks
		await table.put({ deployment_id: ID, project: 'p', status: 'rolling_out', peer_results: [{ node: 'peer-a' }] });
		const holder = await table.lock(ID, { hold: true, scope: 'node' }, {});
		const write = recordPeerActivation(ID, { node: 'peer-a', certification: 'certified' });
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.strictEqual((await table.get(ID)).peer_results[0].activation, undefined, 'written while the row was held');
		await holder.unlock();
		assert.strictEqual(await write, true);
		assert.strictEqual((await table.get(ID)).peer_results[0].activation.activated, true);
	});
});
