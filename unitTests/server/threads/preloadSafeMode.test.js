'use strict';

const assert = require('node:assert');
const path = require('node:path');

const envMgr = require('#src/utility/environment/environmentManager');
const hdbTerms = require('#src/utility/hdbTerms');
const { resetPreloadModules, startWorker } = require('#src/server/threads/manageThreads');

const FIXTURES = path.join(__dirname, 'preloadSafeMode-fixtures');
const WORKER_FIXTURE = path.join(FIXTURES, 'worker.cjs');

async function getWorkerReport() {
	let worker;
	try {
		return await new Promise((resolve, reject) => {
			worker = startWorker(WORKER_FIXTURE, {
				name: 'safe-mode-preload-test',
				autoRestart: false,
				onStarted(spawned) {
					spawned.on('message', (message) => message.type !== 'os-thread-id' && resolve(message));
					spawned.once('error', reject);
					spawned.once('exit', (code) => reject(new Error(`Worker exited before reporting (code ${code})`)));
				},
			});
		});
	} finally {
		if (worker) {
			worker.wasShutdown = true;
			await worker.terminate();
		}
	}
}

describe('worker preloads in safe mode', () => {
	let originalSafeMode;
	let originalPreload;
	let originalPreloadRequire;

	before(() => {
		originalSafeMode = process.env.HARPER_SAFE_MODE;
		originalPreload = envMgr.get(hdbTerms.CONFIG_PARAMS.THREADS_PRELOAD);
		originalPreloadRequire = envMgr.get(hdbTerms.CONFIG_PARAMS.THREADS_PRELOADREQUIRE);
		envMgr.setProperty(hdbTerms.CONFIG_PARAMS.THREADS_PRELOAD, path.join(FIXTURES, 'import.cjs'));
		envMgr.setProperty(hdbTerms.CONFIG_PARAMS.THREADS_PRELOADREQUIRE, path.join(FIXTURES, 'require.cjs'));
		process.env.HARPER_SAFE_MODE = '1';
		resetPreloadModules();
	});

	after(() => {
		envMgr.setProperty(hdbTerms.CONFIG_PARAMS.THREADS_PRELOAD, originalPreload);
		envMgr.setProperty(hdbTerms.CONFIG_PARAMS.THREADS_PRELOADREQUIRE, originalPreloadRequire);
		if (originalSafeMode === undefined) delete process.env.HARPER_SAFE_MODE;
		else process.env.HARPER_SAFE_MODE = originalSafeMode;
		resetPreloadModules();
	});

	it('does not load or add flags for threads.preload and threads.preloadRequire modules', async function () {
		this.timeout(30000);
		const report = await getWorkerReport();
		assert.strictEqual(report.importLoaded, false);
		assert.strictEqual(report.requireLoaded, false);
		assert.strictEqual(report.execArgv.includes('--import'), false);
		// a pointer-compression runtime always requires its native addon guard
		assert.strictEqual(report.execArgv.includes(path.join(FIXTURES, 'require.cjs')), false);
	});

	it('loads both configured preload forms outside safe mode', async function () {
		this.timeout(30000);
		delete process.env.HARPER_SAFE_MODE;
		const report = await getWorkerReport();
		assert.strictEqual(report.importLoaded, true);
		assert.strictEqual(report.requireLoaded, true);
		assert.strictEqual(report.execArgv.includes('--import'), true);
		assert.strictEqual(report.execArgv.includes(path.join(FIXTURES, 'require.cjs')), true);
	});
});
