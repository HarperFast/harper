'use strict';

const testUtils = require('../../testUtils.js');
testUtils.preTestPrep();

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const { startWorker, forceWorkerExit, workers } = require('#src/server/threads/manageThreads');

const FIXTURE = path.join(__dirname, 'forceWorkerExit-fixture.cjs');
const NO_UWS = { HARPER_UWS_UDS: '', HARPER_UWS_HTTP: '' };

let uwsAvailable = false;
try {
	require('#src/native/lib/addon').loadAddon();
	uwsAvailable = true;
} catch {}

function startFixture(env, name = 'force-worker-exit-fixture') {
	return new Promise((resolve, reject) => {
		const worker = startWorker(FIXTURE, {
			autoRestart: false,
			name,
			env: { ...process.env, ...NO_UWS, ...env },
		});
		worker.once('error', reject);
		worker.on('message', (message) => {
			if (message?.type === 'fixture-ready') resolve(worker);
		});
	});
}

describe('forceWorkerExit', function () {
	this.timeout(60000);
	before(function () {
		if (process.versions.bun) this.skip(); // Bun is only ever sent FORCE_EXIT
	});

	afterEach(async function () {
		for (const worker of [...workers]) {
			if (worker.name !== 'force-worker-exit-fixture') continue;
			worker.wasShutdown = true;
			await worker.terminate();
		}
	});

	it('terminates a worker at once, even with the uWS backend in its env', async function () {
		const worker = await startFixture({ HARPER_UWS_UDS: '1', FORCE_EXIT_FIXTURE_HONORS: '1' });
		const exited = once(worker, 'exit');
		const started = Date.now();
		await forceWorkerExit(worker);
		assert.deepStrictEqual(await exited, [1]);
		assert.ok(Date.now() - started < 1000, `terminated after ${Date.now() - started} ms`);
	});

	it('settles at once for a worker that has already exited', async function () {
		const worker = await startFixture({ HARPER_UWS_UDS: '1' });
		worker.wasShutdown = true;
		await worker.terminate();
		const started = Date.now();
		await forceWorkerExit(worker);
		assert.ok(Date.now() - started < 1000, `settled after ${Date.now() - started} ms`);
	});
});

describe('a worker holding uWS sockets', function () {
	this.timeout(60000);
	before(function () {
		// Node's http client reaches a socketPath through a named pipe on Windows, never uWS's AF_UNIX socket
		if (!uwsAvailable || process.platform === 'win32') this.skip();
	});

	for (const [mode, how] of [
		['self-exit', 'exits itself'],
		['in-flight', 'exits itself with a request in flight'],
		['shutdown-now', 'is stopped by shutdownWorkersNow'],
		['main-exit', 'is stopped before main exits'],
	]) {
		it(`${how} without aborting the process`, async function () {
			const socketPath = path.join(os.tmpdir(), `uws-worker-exit-${process.pid}-${mode}.sock`);
			fs.rmSync(socketPath, { force: true });
			const result = await new Promise((resolve) => {
				execFile(
					process.execPath,
					[...process.execArgv, path.join(__dirname, 'uwsWorkerExit-parent.cjs'), mode, socketPath],
					{ timeout: 45000 },
					(error, stdout, stderr) =>
						resolve({ code: error ? error.code : 0, signal: error ? error.signal : null, stdout, stderr })
				);
			});
			fs.rmSync(socketPath, { force: true });
			assert.deepStrictEqual(
				[result.code, result.signal],
				[0, null],
				`child exited ${result.code}/${result.signal}: ${result.stderr.slice(-2000)}`
			);
			assert.match(result.stdout, /survived/);
		});
	}
});
