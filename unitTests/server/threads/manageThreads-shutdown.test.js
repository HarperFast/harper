'use strict';

const { Worker } = require('node:worker_threads');
const path = require('node:path');
const assert = require('node:assert');
const { ITC_EVENT_TYPES } = require('#src/utility/hdbTerms');

const FIXTURE = path.join(__dirname, 'manageThreads-shutdown-fixture.cjs');

function spawnFixture() {
	const worker = new Worker(FIXTURE, { workerData: { addPorts: [], addThreadIds: [], restartNumber: 1 } });
	const ready = new Promise((resolve, reject) => {
		worker.once('error', reject);
		worker.once('exit', (code) => reject(new Error(`Worker exited before reporting ready (${code})`)));
		const onMessage = (msg) => {
			if (msg.type !== 'ready') return;
			worker.off('message', onMessage);
			resolve();
		};
		worker.on('message', onMessage);
	});
	return { worker, ready };
}

async function sendAndAwait(worker, message) {
	return new Promise((resolve, reject) => {
		worker.once('error', reject);
		worker.once('exit', (code) => reject(new Error(`Worker exited before answering (${code})`)));
		const onMessage = (response) => {
			if (response.type !== 'restart-number') return;
			worker.off('message', onMessage);
			resolve(response);
		};
		worker.on('message', onMessage);
		worker.postMessage(message);
	});
}

describe('manageThreads SHUTDOWN handler', () => {
	it('advances the exported restartNumber binding (not a globalThis shadow) on SHUTDOWN', async () => {
		const { worker, ready } = spawnFixture();
		await ready;
		try {
			worker.postMessage({ type: ITC_EVENT_TYPES.SHUTDOWN, restartNumber: 7 });
			const response = await sendAndAwait(worker, { type: 'query-restart-number' });
			assert.strictEqual(
				response.value,
				7,
				'restartNumber should be updated on the real module binding so restart-interrupt checks in ' +
					'databases.ts / threadServer.ts observe it'
			);
		} finally {
			await worker.terminate();
		}
	});

	/** Sends the fixture a drain request and resolves to the exit backstops it asks main for. */
	async function backstopsRequestedFor(message) {
		const { worker, ready } = spawnFixture();
		await ready;
		try {
			const requested = [];
			await new Promise((resolve, reject) => {
				worker.once('error', reject);
				worker.once('exit', (code) => reject(new Error(`Worker exited before answering (${code})`)));
				worker.on('message', (response) => {
					if (response.type === 'extend-shutdown-deadline') requested.push(response.deadlineMs);
					if (response.type === 'deadlines-requested') resolve();
				});
				worker.postMessage(message);
			});
			return requested;
		} finally {
			await worker.terminate();
		}
	}

	it('never asks main for an earlier exit backstop until the drains restore it', async () => {
		const now = Date.now();
		const requested = await backstopsRequestedFor({ type: 'drain-deadlines', deadlines: [now + 600_000, now + 2000] });
		assert.deepStrictEqual(requested.slice(0, 2), [now + 600_000, now + 600_000]);
		assert.strictEqual(requested.length, 3, 'a restore with nothing to restore sends nothing');
		assert.ok(requested[2] < now + 60_000);
	});

	it("keeps a retiring worker alive through a process stop's disconnect window", async () => {
		const now = Date.now();
		const message = { type: 'process-drain', wills: now + 5000, closes: now + 20_000 };
		assert.deepStrictEqual(await backstopsRequestedFor(message), [now + 20_000]);
	});
});
