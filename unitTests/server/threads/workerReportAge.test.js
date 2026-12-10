'use strict';

const assert = require('node:assert');
const path = require('node:path');
const { startWorker, sinceLastWorkerReport } = require('#src/server/threads/manageThreads');
const { waitFor } = require('../../waitFor.js');

const NOW = 1_700_000_000_000;
const FIXTURE = path.join(__dirname, 'stuckWorker-fixture.cjs');

// Registered with `started` as soon as it exists, so a fixture that hangs before it is ready is still torn down.
function startFixtureWorker(mode, started, name = 'http') {
	return new Promise((resolve, reject) => {
		startWorker(FIXTURE, {
			name,
			workerIndex: 0,
			threadCount: 2,
			autoRestart: false,
			argv: [`--${mode}`],
			onStarted(worker) {
				started.push(worker);
				worker.on('message', (message) => {
					if (message.type === 'fixture-ready') resolve(worker);
				});
				worker.once('error', reject);
				worker.once('exit', (code) => reject(new Error(`Worker exited before reporting (code ${code})`)));
			},
		});
	});
}

// Resolves with the report stamps once `count` distinct ones have arrived, so the stamp is shown to advance.
async function distinctReports(worker, count) {
	const stamps = [];
	await waitFor(
		() => {
			const stamp = worker.resources?.updated;
			if (stamp > 0 && stamp !== stamps.at(-1)) stamps.push(stamp);
			return stamps.length >= count;
		},
		{ timeout: 5_000 }
	);
	return stamps;
}

describe('sinceLastWorkerReport', () => {
	it('is undefined for a worker object this thread did not start', () => {
		assert.strictEqual(sinceLastWorkerReport({}, NOW), undefined);
		assert.strictEqual(sinceLastWorkerReport(undefined, NOW), undefined);
	});

	it('counts from the start of a worker that has not reported yet', () => {
		assert.strictEqual(sinceLastWorkerReport({ startedAt: NOW - 4_000 }, NOW), 4_000);
	});

	it('counts from the last resource report once one has arrived, not from the start', () => {
		const worker = { startedAt: NOW - 60_000, resources: { updated: NOW - 1_500 } };
		assert.strictEqual(sinceLastWorkerReport(worker, NOW), 1_500);
	});

	it('reads a report stamped after now as negative silence rather than none', () => {
		assert.strictEqual(sinceLastWorkerReport({ resources: { updated: NOW + 5_000 } }, NOW), -5_000);
	});

	describe('on real workers', function () {
		this.timeout(20_000);
		const started = [];
		afterEach(async () => {
			for (const worker of started.splice(0)) {
				worker.wasShutdown = true;
				await worker.terminate();
			}
		});

		it('stays within a report interval for a worker whose loop turns over, and grows for one that blocked', async () => {
			const healthy = await startFixtureWorker('acknowledge', started);
			const blocked = await startFixtureWorker('block', started);
			assert.ok(blocked.startedAt > 0, 'a started worker carries its start time');
			const stamps = await distinctReports(healthy, 3);
			assert.ok(stamps[1] > stamps[0] && stamps[2] > stamps[1], `report stamps did not advance: ${stamps}`);
			// Two report intervals: the blocked worker never posts, so its silence is its age.
			await waitFor(() => sinceLastWorkerReport(blocked) >= 2_000, { timeout: 5_000 });
			assert.ok(
				sinceLastWorkerReport(healthy) < 2_000,
				`healthy worker silent for ${sinceLastWorkerReport(healthy)}ms`
			);
			assert.strictEqual(blocked.resources?.updated, undefined, 'a worker blocked from the start never reported');
		});

		it('counts from the last report of a worker that reported and then blocked', async () => {
			const worker = await startFixtureWorker('acknowledge', started);
			await distinctReports(worker, 2);
			worker.postMessage({ type: 'fixture-block' });
			await waitFor(() => sinceLastWorkerReport(worker) >= 2_000, { timeout: 5_000 });
			const lastReport = worker.resources.updated;
			assert.ok(lastReport > worker.startedAt, 'silence is measured from its last report, not its start');
			await new Promise((resolve) => setTimeout(resolve, 1_500));
			assert.strictEqual(worker.resources.updated, lastReport, 'a blocked worker posts no further report');
			assert.ok(sinceLastWorkerReport(worker) >= 3_500);
		});

		// A dedicated replication-pool slot is started through the same launcher, which is not load-admitted.
		it('reports from a worker started for the dedicated replication pool', async () => {
			const worker = await startFixtureWorker('acknowledge', started, 'replication');
			await waitFor(() => worker.resources?.updated > 0, { timeout: 5_000 });
			assert.ok(
				sinceLastWorkerReport(worker) < 2_000,
				`replication worker silent for ${sinceLastWorkerReport(worker)}ms`
			);
		});
	});
});
