'use strict';

const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');

const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const { internal: statusInternal, statusForComponent, STATUS, lifecycle } = require('#src/components/status/index');
const configUtils = require('#src/config/configUtils');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const { ComponentPreparationLockTimeoutError } = require('#js/components/componentPreparationLock');
const { waitFor } = require('../waitFor.js');
const { setMainIsWorker, getWorkerIndex } = require('#src/server/threads/manageThreads');

const LOADER = require.resolve('#src/components/componentLoader');

describe('application status across directory scans', function () {
	this.timeout(20000);
	const registry = statusInternal.componentStatusRegistry;
	let componentLoader;
	let componentsRoot;
	let sharedLoader;
	const created = [];
	const plugins = [];

	before(async () => {
		componentsRoot = configUtils.getConfigPath(CONFIG_PARAMS.COMPONENTSROOT);
		await fs.mkdir(componentsRoot, { recursive: true });
		sharedLoader = require.cache[LOADER];
		delete require.cache[LOADER];
		componentLoader = require('#src/components/componentLoader');
	});

	after(() => {
		if (sharedLoader) require.cache[LOADER] = sharedLoader;
		else delete require.cache[LOADER];
	});

	function plugin(name, implementation) {
		componentLoader.TRUSTED_RESOURCE_PLUGINS[name] = implementation;
		plugins.push(name);
	}

	async function application(name, configYaml) {
		const dir = path.join(componentsRoot, name);
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, 'config.yaml'), configYaml);
		created.push(dir);
		return dir;
	}

	async function nestedPackage(parentDir, name, configYaml) {
		const dir = path.join(parentDir, 'node_modules', name);
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, 'config.yaml'), configYaml);
		return dir;
	}

	function scan(interruptedActivationFailures) {
		return componentLoader.loadComponentDirectories(
			new Map(),
			// the main thread of a node with worker threads, which loads no plugin's handleApplication or start
			{ isWorker: false, set() {} },
			new WeakMap(),
			interruptedActivationFailures
		);
	}

	async function outsideDirectory(configYaml) {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'harper-status-pkg-'));
		await fs.writeFile(path.join(dir, 'config.yaml'), configYaml);
		created.push(dir);
		return dir;
	}

	const statusOf = (key) => registry.getStatus(key)?.status;

	beforeEach(() => {
		plugin('statusLoadsProbe', {});
		plugin('statusThrowsProbe', {
			startOnMainThread() {
				throw new Error('threw at load');
			},
		});
	});

	afterEach(async () => {
		for (const name of plugins.splice(0)) delete componentLoader.TRUSTED_RESOURCE_PLUGINS[name];
		for (const dir of created.splice(0)) await fs.rm(dir, { recursive: true, force: true });
		await scan();
		componentLoader.loadedPaths.clear();
		componentLoader.trackBootOutcomes([]);
		registry.reset();
	});

	it('reports a loaded application under its own name', async () => {
		await application('status-healthy-probe', 'statusLoadsProbe: {}\n');

		await scan();

		assert.equal(statusOf('status-healthy-probe'), STATUS.HEALTHY);
		assert.equal(statusOf('status-healthy-probe.statusLoadsProbe'), STATUS.HEALTHY);
	});

	it('heals a failed application on the next scan once its config is fixed', async () => {
		const dir = await application('status-heal-probe', 'branchedDatabases: [data]\n');
		await scan();
		assert.equal(statusOf('status-heal-probe'), STATUS.ERROR, 'precondition: the failure is recorded');

		await fs.writeFile(path.join(dir, 'config.yaml'), 'statusLoadsProbe: {}\n');
		await scan();

		assert.equal(statusOf('status-heal-probe'), STATUS.HEALTHY);
		assert.equal(statusOf('status-heal-probe.statusLoadsProbe'), STATUS.HEALTHY);
	});

	it('retires a failed component the fixed config no longer declares', async () => {
		const dir = await application('status-shrink-probe', 'statusThrowsProbe: {}\n');
		await scan();
		assert.equal(statusOf('status-shrink-probe.statusThrowsProbe'), STATUS.ERROR, 'precondition');

		await fs.writeFile(path.join(dir, 'config.yaml'), 'statusLoadsProbe: {}\n');
		await scan();

		assert.equal(registry.getStatus('status-shrink-probe.statusThrowsProbe'), undefined);
		assert.equal(statusOf('status-shrink-probe.statusLoadsProbe'), STATUS.HEALTHY);
	});

	it('keeps a healthy application cached, and the health it reports itself, across scans', async () => {
		await application('status-runtime-probe', 'statusLoadsProbe: {}\n');
		await scan();
		const loaded = registry.getStatus('status-runtime-probe').lastChecked;
		statusForComponent('status-runtime-probe.live').error('dependency down');

		await scan();

		assert.equal(registry.getStatus('status-runtime-probe').lastChecked, loaded, 'not loaded again');
		assert.equal(statusOf('status-runtime-probe.live'), STATUS.ERROR);
		assert.equal(statusOf('status-runtime-probe'), STATUS.HEALTHY);
	});

	it('heals a cached application once an invalid placement config is corrected', async () => {
		await application('status-place-probe', 'statusLoadsProbe: {}\n');
		const realGetConfigObj = configUtils.getConfigObj;
		try {
			await scan();
			configUtils.getConfigObj = () => ({ 'status-place-probe': { isolated: 'banana' } });
			await scan();
			assert.equal(statusOf('status-place-probe'), STATUS.ERROR, 'precondition: the refusal is recorded');
		} finally {
			configUtils.getConfigObj = realGetConfigObj;
		}

		await scan();

		assert.equal(statusOf('status-place-probe'), STATUS.HEALTHY);
	});

	it('loads a healthy application afresh when it returns from another thread', async () => {
		plugin('statusSecondProbe', {});
		const dir = await application('status-move-probe', 'statusLoadsProbe: {}\n');
		const realGetConfigObj = configUtils.getConfigObj;
		const mainWasWorker = getWorkerIndex() === 0;
		setMainIsWorker(false); // with no worker threads, isolation is refused rather than placed elsewhere
		try {
			await scan();
			assert.equal(statusOf('status-move-probe'), STATUS.HEALTHY, 'precondition: loaded here');
			configUtils.getConfigObj = () => ({ 'status-move-probe': { isolated: true } });
			await scan();
			assert.notEqual(statusOf('status-move-probe'), STATUS.ERROR, 'precondition: placed on another thread');
		} finally {
			configUtils.getConfigObj = realGetConfigObj;
			setMainIsWorker(mainWasWorker);
		}
		await fs.writeFile(path.join(dir, 'config.yaml'), 'statusSecondProbe: {}\n');

		await scan();

		assert.equal(statusOf('status-move-probe.statusSecondProbe'), STATUS.HEALTHY);
	});

	it('records a nested package failure under the scoped key, not as processed', async () => {
		const dir = await application('status-host-probe', 'badpkg:\n  package: badpkg\n');
		await nestedPackage(dir, 'badpkg', 'branchedDatabases: [data]\n');

		await scan();

		assert.equal(statusOf('status-host-probe.badpkg'), STATUS.ERROR);
		assert.equal(registry.getStatus('badpkg'), undefined, 'no entry under the bare package name');
	});

	it('scopes a doubly nested failure under the whole package path', async () => {
		const dir = await application('status-deep-probe', 'midpkg:\n  package: midpkg\n');
		const midDir = await nestedPackage(dir, 'midpkg', 'leafpkg:\n  package: leafpkg\n');
		await nestedPackage(midDir, 'leafpkg', 'branchedDatabases: [data]\n');

		await scan();

		assert.equal(statusOf('status-deep-probe.midpkg.leafpkg'), STATUS.ERROR);
		assert.equal(registry.getStatus('midpkg.leafpkg'), undefined);
		assert.equal(registry.getStatus('leafpkg'), undefined);
	});

	it('heals a failed package linked in from outside the application directory', async () => {
		const dir = await application('status-linked-probe', 'linkedpkg:\n  package: linkedpkg\n');
		const packageDir = await outsideDirectory('branchedDatabases: [data]\n');
		await fs.mkdir(path.join(dir, 'node_modules'), { recursive: true });
		await fs.symlink(packageDir, path.join(dir, 'node_modules', 'linkedpkg'), 'dir');
		await scan();
		assert.equal(statusOf('status-linked-probe.linkedpkg'), STATUS.ERROR, 'precondition');

		await fs.writeFile(path.join(packageDir, 'config.yaml'), 'statusLoadsProbe: {}\n');
		await scan();

		assert.equal(statusOf('status-linked-probe.linkedpkg'), STATUS.HEALTHY);
		assert.equal(statusOf('status-linked-probe.linkedpkg.statusLoadsProbe'), STATUS.HEALTHY);
	});

	it('leaves an error a component reported over the loader failure since', async () => {
		const dir = await application('status-report-probe', 'statusThrowsProbe: {}\n');
		await scan();
		const thrown = registry.getStatus('status-report-probe.statusThrowsProbe').error;
		statusForComponent('status-report-probe.statusThrowsProbe').error('reported by the component', thrown);

		await fs.writeFile(path.join(dir, 'config.yaml'), 'statusLoadsProbe: {}\n');
		await scan();

		const reported = registry.getStatus('status-report-probe.statusThrowsProbe');
		assert.equal(reported?.status, STATUS.ERROR);
		assert.notEqual(reported.loadFailed, true, 'its load failure ended with the plugin dropped');
		assert.equal(reported.message, 'reported by the component');
	});

	it('ends a deferred load healthy once the application loads, not loading', async () => {
		await application('status-deferred-probe', 'statusLoadsProbe: {}\n');
		const waiting = new ComponentPreparationLockTimeoutError('preparation in progress');

		await scan(new Map([['status-deferred-probe', waiting]]));

		await waitFor(() => statusOf('status-deferred-probe') === STATUS.HEALTHY, 5000);
	});

	it('leaves what a cached application reported through a deferred load', async () => {
		await application('status-deferred-cached', 'statusLoadsProbe: {}\n');
		await scan();
		statusForComponent('status-deferred-cached').error('reported by the application');
		const waiting = new ComponentPreparationLockTimeoutError('preparation in progress');

		componentLoader.trackBootOutcomes(['status-deferred-cached']);

		await scan(new Map([['status-deferred-cached', waiting]]));
		await waitFor(() => componentLoader.bootVerdictOf('status-deferred-cached').outcome !== 'pending', 5000);

		assert.equal(registry.getStatus('status-deferred-cached')?.message, 'reported by the application');
	});

	it('keeps a recovery failure for an application whose directory is gone', async () => {
		const dir = await application('status-recovery-probe', 'statusLoadsProbe: {}\n');
		await scan();
		await fs.rm(dir, { recursive: true, force: true });

		await scan(new Map([['status-recovery-probe', new Error('could not restore the previous release')]]));

		assert.equal(statusOf('status-recovery-probe'), STATUS.ERROR);
	});

	it('loads and reports an application recreated after it was retired', async () => {
		const dir = await application('status-return-probe', 'statusLoadsProbe: {}\n');
		await scan();
		await fs.rm(dir, { recursive: true, force: true });
		await scan();
		assert.equal(registry.getStatus('status-return-probe'), undefined, 'precondition: retired');

		await application('status-return-probe', 'statusLoadsProbe: {}\n');
		await scan();

		assert.equal(statusOf('status-return-probe'), STATUS.HEALTHY);
	});

	it('keeps an application whose name extends a removed or retried one', async () => {
		const shop = await application('status-shop', 'statusThrowsProbe: {}\n');
		await application('status-shop.eu', 'statusThrowsProbe: {}\n');
		await scan();
		assert.equal(statusOf('status-shop.eu.statusThrowsProbe'), STATUS.ERROR, 'precondition');

		await fs.writeFile(path.join(shop, 'config.yaml'), 'statusLoadsProbe: {}\n');
		await scan();
		assert.equal(statusOf('status-shop.eu.statusThrowsProbe'), STATUS.ERROR, 'retrying status-shop leaves it');

		await fs.rm(shop, { recursive: true, force: true });
		await scan();
		assert.equal(registry.getStatus('status-shop'), undefined);
		assert.equal(statusOf('status-shop.eu.statusThrowsProbe'), STATUS.ERROR, 'retiring status-shop leaves it');
	});

	it('leaves a still-declared component its newer report through a retry', async () => {
		const dir = await application('status-kept-report', 'statusLoadsProbe: {}\nstatusThrowsProbe: {}\n');
		await scan();
		statusForComponent('status-kept-report.statusLoadsProbe').error('reported at runtime');

		await fs.writeFile(path.join(dir, 'config.yaml'), 'statusLoadsProbe: {}\n');
		await scan();

		const kept = registry.getStatus('status-kept-report.statusLoadsProbe');
		assert.equal(kept?.status, STATUS.ERROR);
		assert.equal(kept.message, 'reported at runtime');
	});

	it('retires what a retried application loaded before but no longer declares', async () => {
		plugin('statusAlsoLoadsProbe', {});
		const dir = await application('status-dropped-probe', 'statusLoadsProbe: {}\nstatusThrowsProbe: {}\n');
		await scan();
		assert.equal(statusOf('status-dropped-probe.statusLoadsProbe'), STATUS.HEALTHY, 'precondition');

		await fs.writeFile(path.join(dir, 'config.yaml'), 'statusAlsoLoadsProbe: {}\n');
		await scan();

		assert.equal(registry.getStatus('status-dropped-probe.statusLoadsProbe'), undefined);
		assert.equal(statusOf('status-dropped-probe.statusAlsoLoadsProbe'), STATUS.HEALTHY);
	});

	it("keeps an application's failure that another application's skipped nested package shares a key with", async () => {
		const devMode = process.env.DEV_MODE;
		delete process.env.DEV_MODE;
		try {
			await application('status-dot.eu', 'branchedDatabases: [data]\n');
			await scan();
			assert.equal(statusOf('status-dot.eu'), STATUS.ERROR, 'precondition');

			await application('status-dot', 'eu:\n  package: eu\n  loadComponent: dev-only\n');
			await scan();

			assert.equal(statusOf('status-dot.eu'), STATUS.ERROR);
		} finally {
			if (devMode !== undefined) process.env.DEV_MODE = devMode;
		}
	});

	it("keeps the status of an application that a removed one's nested package shared a key with", async () => {
		const shop = await application('status-dotted', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'statusLoadsProbe: {}\n');
		await scan();
		await application('status-dotted.eu', 'statusLoadsProbe: {}\n');
		await scan();

		await fs.rm(shop, { recursive: true, force: true });
		await scan();

		assert.equal(statusOf('status-dotted.eu'), STATUS.HEALTHY);
		assert.equal(statusOf('status-dotted.eu.statusLoadsProbe'), STATUS.HEALTHY);
	});

	it("keeps the statuses a still-loaded application's nested package reported when an application sharing the key is removed", async () => {
		const shop = await application('status-kept', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'statusLoadsProbe: {}\n');
		await scan();
		const shopEu = await application('status-kept.eu', 'statusLoadsProbe: {}\n');
		await scan();

		await fs.rm(shopEu, { recursive: true, force: true });
		await scan();

		assert.equal(statusOf('status-kept.eu'), STATUS.HEALTHY);
		assert.equal(statusOf('status-kept.eu.statusLoadsProbe'), STATUS.HEALTHY);
	});

	it("restores a still-loaded nested package's statuses once the application that reported over them is removed", async () => {
		const shopEu = await application('status-back.eu', 'statusLoadsProbe: {}\n');
		await scan();
		const shop = await application('status-back', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'statusLoadsProbe: {}\n');
		await scan();

		await fs.rm(shopEu, { recursive: true, force: true });
		await scan();
		await scan();

		assert.equal(statusOf('status-back.eu'), STATUS.HEALTHY);
		assert.equal(statusOf('status-back.eu.statusLoadsProbe'), STATUS.HEALTHY);
	});

	it("restores an application's own status once a removed application's nested failure over it is cleared", async () => {
		const shop = await application('status-over', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');
		await application('status-over.eu', 'statusLoadsProbe: {}\n');
		await scan();
		assert.equal(statusOf('status-over.eu'), STATUS.ERROR, 'precondition: the nested failure stands over it');

		await fs.rm(shop, { recursive: true, force: true });
		await scan();

		assert.equal(statusOf('status-over.eu'), STATUS.HEALTHY);
	});

	it("restores an application's own status once a retried application no longer writes its nested failure over it", async () => {
		const shop = await application('status-under', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');
		await application('status-under.eu', 'statusLoadsProbe: {}\n');
		await scan();
		assert.equal(statusOf('status-under.eu'), STATUS.ERROR, 'precondition: the nested failure stands over it');

		await fs.writeFile(path.join(shop, 'config.yaml'), 'statusLoadsProbe: {}\n');
		// list the application whose status was written over first, so its own load comes before the retry that frees it
		const fsSync = require('node:fs');
		const { syncBuiltinESMExports } = require('node:module');
		const readdirSync = fsSync.readdirSync;
		let reordered = false;
		fsSync.readdirSync = (dir, options) => {
			const entries = readdirSync(dir, options);
			if (dir !== componentsRoot) return entries;
			reordered = true;
			const coveredFirst = (entry) => ((entry.name ?? entry) === 'status-under.eu' ? 0 : 1);
			return entries.slice().sort((a, b) => coveredFirst(a) - coveredFirst(b));
		};
		syncBuiltinESMExports();
		try {
			await scan();
		} finally {
			fsSync.readdirSync = readdirSync;
			syncBuiltinESMExports();
		}
		assert.ok(reordered, 'the scan read the reordered listing');

		assert.equal(statusOf('status-under.eu'), STATUS.HEALTHY);
		assert.equal(statusOf('status-under'), STATUS.HEALTHY);
	});

	it('does not reload an application on every scan while another keeps failing over it', async () => {
		const shop = await application('status-loop', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');
		await application('status-loop.eu', 'statusLoadsProbe: {}\n');
		await scan();
		const loaded = registry.getStatus('status-loop.eu.statusLoadsProbe').lastChecked;

		await scan();
		await scan();

		assert.equal(registry.getStatus('status-loop.eu.statusLoadsProbe').lastChecked, loaded, 'not loaded again');
		assert.equal(statusOf('status-loop.eu'), STATUS.ERROR, "the failing parent's failure still shows");
	});

	it('leaves an application whose load is still in flight for that load to finish before retrying it', async () => {
		let release;
		const gate = new Promise((resolve) => (release = resolve));
		plugin('statusSlowProbe', { startOnMainThread: () => gate });
		await application('status-inflight', 'statusThrowsProbe: {}\nstatusSlowProbe: {}\n');
		const first = scan();
		await waitFor(() => statusOf('status-inflight.statusThrowsProbe') === STATUS.ERROR, 5000);

		const second = scan();
		await new Promise((resolve) => setTimeout(resolve, 1000));

		assert.equal(statusOf('status-inflight.statusThrowsProbe'), STATUS.ERROR, 'not cleared under the running load');
		release();
		await first;
		await second;
	});

	it('does not load a refused application that a retried one stops covering', async () => {
		plugin('statusMaybeThrows', {
			startOnMainThread(options) {
				if (options.fail) throw new Error('threw at load');
			},
		});
		await application('status-gate.eu', 'statusMaybeThrows: {}\n');
		await scan();
		const shop = await application('status-gate', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'statusMaybeThrows:\n  fail: true\n');
		await scan();
		assert.equal(statusOf('status-gate.eu.statusMaybeThrows'), STATUS.ERROR, 'precondition');

		await fs.writeFile(path.join(shop, 'config.yaml'), '# nothing to load\n');
		const refusal = new Error('release of status-gate.eu was rejected');
		await componentLoader.loadComponentDirectories(
			new Map(),
			{ isWorker: false, set() {} },
			new WeakMap(),
			undefined,
			new Map([['status-gate.eu', refusal]])
		);

		assert.equal(registry.getStatus('status-gate.eu')?.message, refusal.message);
	});

	it("releases a retried application's parked keys when another load rejects the scan", async () => {
		const shop = await application('status-reject', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');
		await application('status-reject.eu', 'statusLoadsProbe: {}\n');
		await scan();
		assert.equal(statusOf('status-reject.eu'), STATUS.ERROR, 'precondition: the nested failure stands over it');

		const runHdbApp = process.env.RUN_HDB_APP;
		process.env.RUN_HDB_APP = path.join(os.tmpdir(), 'harper-status-missing-app');
		try {
			await assert.rejects(
				componentLoader.loadComponentDirectories(
					new Map(),
					{ isWorker: false, set() {} },
					new WeakMap(),
					undefined,
					new Map([['status-reject', new Error('release of status-reject was rejected')]])
				)
			);
		} finally {
			if (runHdbApp === undefined) delete process.env.RUN_HDB_APP;
			else process.env.RUN_HDB_APP = runHdbApp;
		}

		assert.notEqual(statusOf('status-reject.eu'), STATUS.ERROR, "the refused application's failure is released");
	});

	it('does not load a released application whose directory went away during the scan', async () => {
		const shop = await application('status-gone', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');
		const shopEu = await application('status-gone.eu', 'statusLoadsProbe: {}\n');
		await scan();
		assert.equal(statusOf('status-gone.eu'), STATUS.ERROR, 'precondition: the nested failure stands over it');

		plugin('statusRemovesProbe', {
			startOnMainThread() {
				require('node:fs').rmSync(shopEu, { recursive: true, force: true });
			},
		});
		await fs.writeFile(path.join(shop, 'config.yaml'), 'statusRemovesProbe: {}\n');
		await scan();

		assert.equal(registry.getStatus('status-gone.eu'), undefined);
	});

	it('loads a returning application once, though it was released while gone', async () => {
		const shop = await application('status-again', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');
		const shopEu = await application('status-again.eu', 'statusLoadsProbe: {}\n');
		await scan();
		plugin('statusRemovesAgainProbe', {
			startOnMainThread() {
				require('node:fs').rmSync(shopEu, { recursive: true, force: true });
			},
		});
		await fs.writeFile(path.join(shop, 'config.yaml'), 'statusRemovesAgainProbe: {}\n');
		await scan();
		await scan();

		let loads = 0;
		plugin('statusCountsThrowsProbe', {
			startOnMainThread() {
				loads++;
				throw new Error('threw at load');
			},
		});
		await application('status-again.eu', 'statusCountsThrowsProbe: {}\n');
		await scan();

		assert.equal(loads, 1);
	});

	it("keeps a dedicated worker's failure that a colliding load on this thread would write over", async () => {
		lifecycle.dedicatedWorkerFailed('status-iso.eu', new Error('dedicated worker did not start'), 'failed to load');
		const shop = await application('status-iso', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'statusLoadsProbe: {}\n');

		await scan();

		assert.equal(statusOf('status-iso.eu'), STATUS.ERROR);
		assert.equal(registry.getStatus('status-iso.eu').message, 'failed to load');
	});

	it("keeps a dedicated worker's failure through a colliding load's failure, and after it is fixed", async () => {
		lifecycle.dedicatedWorkerFailed('status-isof.eu', new Error('dedicated worker did not start'), 'failed to load');
		const shop = await application('status-isof', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');
		await scan();
		assert.equal(registry.getStatus('status-isof.eu')?.message, 'failed to load', 'after the colliding failure');

		await fs.writeFile(path.join(shop, 'config.yaml'), 'statusLoadsProbe: {}\n');
		await scan();

		assert.equal(registry.getStatus('status-isof.eu')?.message, 'failed to load', 'after the fix');
		assert.equal(statusOf('status-isof'), STATUS.HEALTHY);
	});

	it('lets an application that is no longer isolated write over its old dedicated-worker report', async () => {
		lifecycle.dedicatedWorkerFailed('status-unisolated', new Error('dedicated worker did not start'), 'failed to load');
		await application('status-unisolated', 'statusLoadsProbe: {}\n');

		await scan();

		assert.equal(statusOf('status-unisolated'), STATUS.HEALTHY);
	});

	it("keeps a dedicated worker's running report through a colliding load's failure", async () => {
		lifecycle.dedicatedWorkerRunning('status-isor.eu', 'dedicated worker is running');
		const shop = await application('status-isor', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');

		await scan();

		assert.equal(statusOf('status-isor.eu'), STATUS.HEALTHY);
		assert.equal(registry.getStatus('status-isor.eu').message, 'dedicated worker is running');
	});

	it('has the routing thread write dedicated-worker statuses only through the calls that claim them', async () => {
		const source = await fs.readFile(path.join(__dirname, '../../server/threads/socketRouter.ts'), 'utf8');
		assert.doesNotMatch(source, /componentLifecycle\.(failed|loaded)\(/);
		assert.match(source, /componentLifecycle\.dedicatedWorkerFailed\(/);
		assert.match(source, /componentLifecycle\.dedicatedWorkerRunning\(/);
	});

	it('lets an application no longer isolated replace its claimed report, whatever source it inherited', async () => {
		statusForComponent('status-sourced').error('reported by the application');
		lifecycle.dedicatedWorkerFailed('status-sourced', new Error('dedicated worker did not start'), 'failed to load');
		await application('status-sourced', 'statusLoadsProbe: {}\n');

		await scan();

		assert.equal(statusOf('status-sourced'), STATUS.HEALTHY);
	});

	it('heals an application no longer isolated whose self-report a dedicated worker failure and a main failure carried', async () => {
		statusForComponent('status-carried').error('reported by the application');
		lifecycle.dedicatedWorkerFailed('status-carried', new Error('dedicated worker did not start'), 'failed to load');
		const dir = await application('status-carried', 'branchedDatabases: [data]\n');
		await scan();
		assert.equal(statusOf('status-carried'), STATUS.ERROR, 'precondition');

		await fs.writeFile(path.join(dir, 'config.yaml'), 'statusLoadsProbe: {}\n');
		await scan();

		assert.equal(statusOf('status-carried'), STATUS.HEALTHY);
	});

	it("keeps a dedicated worker's failure through main's own failure of the application and its retry", async () => {
		lifecycle.dedicatedWorkerFailed('status-isokeep', new Error('dedicated worker did not start'), 'failed to load');
		await application('status-isokeep', 'branchedDatabases: [data]\n');
		await scan();
		assert.equal(registry.getStatus('status-isokeep')?.loadFailedOnWorker, true, 'precondition');

		await scan();

		assert.equal(registry.getStatus('status-isokeep')?.loadFailedOnWorker, true);
	});

	it("does not end another application's failure when an application no longer isolated loads", async () => {
		lifecycle.dedicatedWorkerFailed('status-unheld.eu', new Error('dedicated worker did not start'), 'failed to load');
		const shop = await application('status-unheld', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');
		await scan();
		assert.equal(registry.getStatus('status-unheld.eu')?.loadFailed, true, 'precondition');
		await application('status-unheld.eu', 'statusLoadsProbe: {}\n');

		await scan();

		assert.equal(registry.getStatus('status-unheld.eu')?.loadFailed, true);
	});

	for (const [outcome, reloadedConfig, endsHealthy] of [
		['fails again', 'eu:\n  package: eu\n', false],
		['heals', '', true],
	]) {
		it(`holds a dedicated worker's failure through a deferred reload that ${outcome}, then settles it`, async () => {
			const name = `status-window-${outcome.split(' ')[0]}`;
			let reloading;
			let release;
			const gate = new Promise((resolve) => (release = resolve));
			plugin(`${name}Gate`, {
				startOnMainThread() {
					reloading = true;
					return gate;
				},
			});
			lifecycle.dedicatedWorkerFailed(`${name}.eu`, new Error('dedicated worker did not start'), 'failed to load');
			const shop = await application(name, 'eu:\n  package: eu\n');
			await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');
			await scan();
			await application(`${name}.eu`, 'statusLoadsProbe: {}\n');
			// the gate holds the reload before it reaches `eu`
			await fs.writeFile(path.join(shop, 'config.yaml'), `${name}Gate: {}\n${reloadedConfig}`);

			// its preparation is still settling, so its reload runs after this scan's loads
			componentLoader.trackBootOutcomes([name]);
			let pending;
			try {
				const scanning = scan(new Map([[name, new ComponentPreparationLockTimeoutError('preparation in progress')]]));
				await waitFor(() => reloading && statusOf(`${name}.eu.statusLoadsProbe`) === STATUS.HEALTHY, 5000);
				pending = registry.getStatus(`${name}.eu`);
				release();
				await scanning;
			} finally {
				release();
			}
			await waitFor(() => componentLoader.bootVerdictOf(name).outcome !== 'pending', 5000);
			assert.equal(pending?.loadFailedOnWorker, true, 'the colliding load leaves it while the reload is pending');
			assert.equal(pending?.message, 'failed to load');
			// the released application reloads on the next scan
			await scan();

			if (endsHealthy) {
				assert.equal(statusOf(`${name}.eu`), STATUS.HEALTHY, 'released once the reload records it no longer');
				assert.notEqual(registry.getStatus(`${name}.eu`)?.loadFailed, true);
			} else {
				assert.equal(registry.getStatus(`${name}.eu`)?.loadFailedOnWorker, true, 'kept: the reload recorded it again');
				assert.equal(registry.getStatus(`${name}.eu`)?.message, 'failed to load');
			}
		});
	}

	it('gives up the failures of a retried application that does not load in the scan', async () => {
		lifecycle.dedicatedWorkerFailed('status-refused.eu', new Error('dedicated worker did not start'), 'failed to load');
		const shop = await application('status-refused', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');
		await scan();
		await application('status-refused.eu', 'statusLoadsProbe: {}\n');
		await scan();
		assert.equal(registry.getStatus('status-refused.eu')?.loadFailed, true, 'precondition');

		// retried before the scan's loads, then refused rather than loaded
		await componentLoader.loadComponentDirectories(
			new Map(),
			{ isWorker: false, set() {} },
			new WeakMap(),
			undefined,
			new Map([['status-refused', new Error('release of status-refused was rejected')]])
		);

		assert.equal(statusOf('status-refused.eu'), STATUS.HEALTHY);
		assert.notEqual(registry.getStatus('status-refused.eu')?.loadFailed, true);
	});

	it('does not release a failure whose key took a newer report during the retry', async () => {
		plugin('statusReportsOverProbe', {
			startOnMainThread() {
				statusForComponent('status-newer.eu').warning('reported during the retry');
			},
		});
		lifecycle.dedicatedWorkerFailed('status-newer.eu', new Error('dedicated worker did not start'), 'failed to load');
		const shop = await application('status-newer', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');
		await scan();
		await application('status-newer.eu', 'statusLoadsProbe: {}\n');
		await scan();
		assert.equal(registry.getStatus('status-newer.eu')?.loadFailed, true, 'precondition');

		// healed, and its reload reports on the key it had failed
		await fs.writeFile(path.join(shop, 'config.yaml'), 'statusReportsOverProbe: {}\n');
		await scan();

		assert.equal(registry.getStatus('status-newer.eu')?.message, 'reported during the retry');
	});

	it('keeps a newer report on a key it owned when a release queues its retry again before its reload', async () => {
		const shop = await application('status-twice', 'b:\n  package: b\n');
		await nestedPackage(shop, 'b', 'branchedDatabases: [data]\n');
		const middle = await application('status-twice.b', 'c:\n  package: c\n');
		await nestedPackage(middle, 'c', 'branchedDatabases: [data]\n');
		await application('status-twice.b.c', 'statusLoadsProbe: {}\n');
		await scan();
		assert.equal(registry.getStatus('status-twice.b.c')?.loadFailed, true, 'precondition');
		statusForComponent('status-twice.b.c').warning('reported after the failure');

		// healing `status-twice` releases `status-twice.b` after the pre-load retry, and its deferred reload retries it again
		await fs.writeFile(path.join(shop, 'config.yaml'), '');
		await fs.writeFile(path.join(middle, 'config.yaml'), '');
		componentLoader.trackBootOutcomes(['status-twice.b']);
		await scan(new Map([['status-twice.b', new ComponentPreparationLockTimeoutError('preparation in progress')]]));
		await waitFor(() => componentLoader.bootVerdictOf('status-twice.b').outcome !== 'pending', 5000);

		assert.equal(registry.getStatus('status-twice.b.c')?.message, 'reported after the failure');
		assert.notEqual(registry.getStatus('status-twice.b.c')?.loadFailed, true);
	});

	it('keeps the failure over an application no longer isolated while the application failing over it keeps failing', async () => {
		lifecycle.dedicatedWorkerFailed('status-still.eu', new Error('dedicated worker did not start'), 'failed to load');
		const shop = await application('status-still', 'eu:\n  package: eu\n');
		await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');
		await scan();
		await application('status-still.eu', 'statusLoadsProbe: {}\n');
		await scan();

		await scan();

		assert.equal(registry.getStatus('status-still.eu')?.loadFailed, true);
	});

	for (const [ending, endIt] of [
		['heals', (shop) => fs.writeFile(path.join(shop, 'config.yaml'), 'statusLoadsProbe: {}\n')],
		['is removed', (shop) => fs.rm(shop, { recursive: true, force: true })],
	]) {
		it(`loads an application no longer isolated again once the application failing over it ${ending}`, async () => {
			const name = `status-blocked-${ending.split(' ').pop()}`;
			lifecycle.dedicatedWorkerFailed(`${name}.eu`, new Error('dedicated worker did not start'), 'failed to load');
			const shop = await application(name, 'eu:\n  package: eu\n');
			await nestedPackage(shop, 'eu', 'branchedDatabases: [data]\n');
			await scan();
			await application(`${name}.eu`, 'statusLoadsProbe: {}\n');
			await scan();
			assert.equal(registry.getStatus(`${name}.eu`)?.loadFailed, true, 'precondition');

			await endIt(shop);
			await scan();

			assert.equal(statusOf(`${name}.eu`), STATUS.HEALTHY);
			assert.notEqual(registry.getStatus(`${name}.eu`)?.loadFailed, true);
		});
	}

	describe('with drainOnLoadFailure (#5456)', () => {
		const env = require('#src/utility/environment/environmentManager');
		const status = require('#src/server/status/index');
		const originalThreadCount = env.get(CONFIG_PARAMS.THREADS_COUNT);
		const availability = async () => {
			status.resetLoadFailuresCache();
			return (await status.get({ id: 'availability' }))?.status;
		};

		before(async () => {
			env.setProperty(CONFIG_PARAMS.STATUS_DRAINONLOADFAILURE, true);
			// main's own failures count only when it is the one thread
			env.setProperty(CONFIG_PARAMS.THREADS_COUNT, 0);
			await status.set({ id: 'availability', status: 'Available' });
		});

		after(async () => {
			env.setProperty(CONFIG_PARAMS.STATUS_DRAINONLOADFAILURE, undefined);
			env.setProperty(CONFIG_PARAMS.THREADS_COUNT, originalThreadCount);
			status.resetLoadFailuresCache();
			await status.clear({ id: 'availability' });
		});

		const failing = 'branchedDatabases: [data]\n';
		async function bothFailing(name, applicationFailsLast) {
			const failApplication = () => application(`${name}.eu`, failing);
			if (!applicationFailsLast) {
				await failApplication();
				await scan();
			}
			const shop = await application(name, 'eu:\n  package: eu\n');
			await nestedPackage(shop, 'eu', failing);
			await scan();
			if (applicationFailsLast) {
				await failApplication();
				await scan();
			}
			assert.equal(registry.getStatus(`${name}.eu`)?.loadFailed, true, 'precondition');
			return shop;
		}

		for (const [order, applicationFailsLast] of [
			['the application failing last', true],
			['the nested package failing last', false],
		]) {
			it(`stays drained when the application sharing a failing nested package's key is fixed, ${order}`, async () => {
				const name = `status-open-${applicationFailsLast ? 'app' : 'pkg'}`;
				const shop = await bothFailing(name, applicationFailsLast);
				let reloading;
				let release;
				const gate = new Promise((resolve) => (release = resolve));
				plugin(`${name}Gate`, {
					startOnMainThread() {
						reloading = true;
						return gate;
					},
				});
				// `shop` still fails `eu`, but its reload is held before reaching it
				await fs.writeFile(path.join(shop, 'config.yaml'), `${name}Gate: {}\neu:\n  package: eu\n`);
				await application(`${name}.eu`, 'statusLoadsProbe: {}\n');

				componentLoader.trackBootOutcomes([name]);
				let whileReloading;
				let availableWhileReloading;
				try {
					const scanning = scan(new Map([[name, new ComponentPreparationLockTimeoutError('preparation in progress')]]));
					await waitFor(() => reloading && statusOf(`${name}.eu.statusLoadsProbe`) === STATUS.HEALTHY, 5000);
					whileReloading = registry.getStatus(`${name}.eu`)?.loadFailed;
					availableWhileReloading = await availability();
					release();
					await scanning;
				} finally {
					release();
				}
				await waitFor(() => componentLoader.bootVerdictOf(name).outcome !== 'pending', 5000);

				assert.equal(whileReloading, true, 'the fixed application does not end the nested package failure');
				assert.equal(availableWhileReloading, 'Unavailable');
				assert.equal(registry.getStatus(`${name}.eu`)?.loadFailed, true);
				assert.equal(await availability(), 'Unavailable');
			});

			it(`returns once the nested package sharing a fixed application's key is dropped, ${order}`, async () => {
				const name = `status-stuck-${applicationFailsLast ? 'app' : 'pkg'}`;
				const shop = await bothFailing(name, applicationFailsLast);
				await application(`${name}.eu`, 'statusLoadsProbe: {}\n');
				await scan();

				await fs.writeFile(path.join(shop, 'config.yaml'), '# nothing to load\n');
				await scan();
				await scan();

				assert.notEqual(registry.getStatus(`${name}.eu`)?.loadFailed, true);
				assert.equal(statusOf(`${name}.eu`), STATUS.HEALTHY);
				assert.equal(await availability(), 'Available');
			});
		}
	});

	it('retires a removed application and everything under it on the next scan', async () => {
		const dir = await application('status-retire-probe', 'statusThrowsProbe: {}\n');
		await scan();
		statusForComponent('status-retire-probe.live').warning('reported by the application');
		assert.equal(statusOf('status-retire-probe.statusThrowsProbe'), STATUS.ERROR, 'precondition');

		await fs.rm(dir, { recursive: true, force: true });
		await scan();

		assert.equal(registry.getStatus('status-retire-probe'), undefined);
		assert.equal(registry.getStatus('status-retire-probe.statusThrowsProbe'), undefined);
		assert.equal(registry.getStatus('status-retire-probe.live'), undefined);
	});
});

describe('ComponentStatusRegistry retire and remove', () => {
	const { ComponentStatusRegistry } = statusInternal;

	it('retires a component with its sub-components, leaving similarly prefixed names', () => {
		const registry = new ComponentStatusRegistry();
		registry.setStatus('dead-app', STATUS.ERROR, 'load failed', 'boom');
		registry.setStatus('dead-app.rest', STATUS.ERROR, 'plugin failed', 'boom');
		registry.setStatus('dead-apple', STATUS.HEALTHY, 'unrelated');

		registry.retire('dead-app');

		assert.equal(registry.getStatus('dead-app'), undefined);
		assert.equal(registry.getStatus('dead-app.rest'), undefined);
		assert.equal(registry.getStatus('dead-apple').status, STATUS.HEALTHY);
	});

	it('retires a component but keeps the subtrees named to keep', () => {
		const registry = new ComponentStatusRegistry();
		registry.setStatus('shop', STATUS.ERROR, 'load failed', 'boom');
		registry.setStatus('shop.rest', STATUS.HEALTHY);
		registry.setStatus('shop.eu', STATUS.HEALTHY);
		registry.setStatus('shop.eu.rest', STATUS.ERROR, 'plugin failed', 'boom');

		registry.retire('shop', ['shop.eu']);

		assert.deepEqual([...registry.getAllStatuses().keys()].sort(), ['shop.eu', 'shop.eu.rest']);
	});

	it('removes one component, leaving its sub-components', () => {
		const registry = new ComponentStatusRegistry();
		registry.setStatus('app', STATUS.ERROR, 'load failed', 'boom');
		registry.setStatus('app.rest', STATUS.HEALTHY);

		registry.remove('app');

		assert.equal(registry.getStatus('app'), undefined);
		assert.equal(registry.getStatus('app.rest').status, STATUS.HEALTHY);
	});
});

describe('application status on a thread that has run plugins', function () {
	this.timeout(20000);
	const registry = statusInternal.componentStatusRegistry;
	let componentLoader;
	let sharedLoader;
	let dir;

	before(() => {
		sharedLoader = require.cache[LOADER];
		delete require.cache[LOADER];
		componentLoader = require('#src/components/componentLoader');
	});

	after(async () => {
		if (dir) await fs.rm(dir, { recursive: true, force: true });
		if (sharedLoader) require.cache[LOADER] = sharedLoader;
		else delete require.cache[LOADER];
		registry.reset();
	});

	it("leaves an application's status that it cannot reload here when a removed application had written it", async () => {
		const root = configUtils.getConfigPath(CONFIG_PARAMS.COMPONENTSROOT);
		componentLoader.TRUSTED_RESOURCE_PLUGINS.statusServedLoadsProbe = {};
		const shop = path.join(root, 'status-served-shop');
		const shopEu = path.join(root, 'status-served-shop.eu');
		await fs.mkdir(path.join(shop, 'node_modules', 'eu'), { recursive: true });
		await fs.writeFile(path.join(shop, 'config.yaml'), 'eu:\n  package: eu\n');
		await fs.writeFile(path.join(shop, 'node_modules', 'eu', 'config.yaml'), 'statusServedLoadsProbe: {}\n');
		try {
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });
			// added after `status-served-shop`'s nested `eu` already reported under its name
			await fs.mkdir(shopEu, { recursive: true });
			await fs.writeFile(path.join(shopEu, 'config.yaml'), 'statusServedLoadsProbe: {}\n');
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });
			assert.equal(registry.getStatus('status-served-shop.eu')?.status, STATUS.HEALTHY, 'precondition');

			await fs.rm(shop, { recursive: true, force: true });
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });

			assert.equal(registry.getStatus('status-served-shop.eu')?.status, STATUS.HEALTHY);
		} finally {
			await fs.rm(shop, { recursive: true, force: true });
			await fs.rm(shopEu, { recursive: true, force: true });
		}
	});

	it("clears a removed application's failure over one it cannot reload here, and the keys only it declared", async () => {
		const root = configUtils.getConfigPath(CONFIG_PARAMS.COMPONENTSROOT);
		componentLoader.TRUSTED_RESOURCE_PLUGINS.statusServedLoadsProbe = {};
		const shop = path.join(root, 'status-pinned');
		const shopEu = path.join(root, 'status-pinned.eu');
		await fs.mkdir(path.join(shop, 'node_modules', 'eu'), { recursive: true });
		await fs.writeFile(path.join(shop, 'config.yaml'), 'eu:\n  package: eu\n');
		await fs.writeFile(path.join(shop, 'node_modules', 'eu', 'config.yaml'), 'onlyInShop:\n  package: missing\n');
		try {
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });
			await fs.mkdir(shopEu, { recursive: true });
			await fs.writeFile(path.join(shopEu, 'config.yaml'), 'statusServedLoadsProbe: {}\n');
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });
			assert.equal(registry.getStatus('status-pinned.eu.onlyInShop')?.status, STATUS.ERROR, 'precondition');

			await fs.rm(shop, { recursive: true, force: true });
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });

			assert.notEqual(registry.getStatus('status-pinned.eu')?.status, STATUS.ERROR);
			assert.equal(registry.getStatus('status-pinned.eu.onlyInShop'), undefined);
		} finally {
			await fs.rm(shop, { recursive: true, force: true });
			await fs.rm(shopEu, { recursive: true, force: true });
		}
	});

	it("does not leave a removed application's failure on a plugin key another it cannot reload here also loaded", async () => {
		const root = configUtils.getConfigPath(CONFIG_PARAMS.COMPONENTSROOT);
		componentLoader.TRUSTED_RESOURCE_PLUGINS.statusServedMaybeThrows = {
			startOnMainThread(options) {
				if (options.fail) throw new Error('threw at load');
			},
		};
		const shop = path.join(root, 'status-shared');
		const shopEu = path.join(root, 'status-shared.eu');
		await fs.mkdir(shopEu, { recursive: true });
		await fs.writeFile(path.join(shopEu, 'config.yaml'), 'statusServedMaybeThrows: {}\n');
		try {
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });
			await fs.mkdir(path.join(shop, 'node_modules', 'eu'), { recursive: true });
			await fs.writeFile(path.join(shop, 'config.yaml'), 'eu:\n  package: eu\n');
			await fs.writeFile(
				path.join(shop, 'node_modules', 'eu', 'config.yaml'),
				'statusServedMaybeThrows:\n  fail: true\n'
			);
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });
			assert.equal(
				registry.getStatus('status-shared.eu.statusServedMaybeThrows')?.status,
				STATUS.ERROR,
				'precondition'
			);

			await fs.rm(shop, { recursive: true, force: true });
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });

			assert.notEqual(registry.getStatus('status-shared.eu.statusServedMaybeThrows')?.status, STATUS.ERROR);
			assert.notEqual(registry.getStatus('status-shared.eu.statusServedMaybeThrows')?.loadFailed, true);
		} finally {
			delete componentLoader.TRUSTED_RESOURCE_PLUGINS.statusServedMaybeThrows;
			await fs.rm(shop, { recursive: true, force: true });
			await fs.rm(shopEu, { recursive: true, force: true });
		}
	});

	it('keeps the failure of one it cannot reload here when a removed application had failed over it', async () => {
		const root = configUtils.getConfigPath(CONFIG_PARAMS.COMPONENTSROOT);
		const shop = path.join(root, 'status-twice');
		const shopEu = path.join(root, 'status-twice.eu');
		await fs.mkdir(shopEu, { recursive: true });
		await fs.writeFile(path.join(shopEu, 'config.yaml'), 'branchedDatabases: [data]\n');
		try {
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });
			assert.equal(registry.getStatus('status-twice.eu')?.loadFailed, true, 'precondition');
			// added after `status-twice.eu` failed, so its nested `eu` fails over that failure
			await fs.mkdir(path.join(shop, 'node_modules', 'eu'), { recursive: true });
			await fs.writeFile(path.join(shop, 'config.yaml'), 'eu:\n  package: eu\n');
			await fs.writeFile(path.join(shop, 'node_modules', 'eu', 'config.yaml'), 'branchedDatabases: [data]\n');
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });

			await fs.rm(shop, { recursive: true, force: true });
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });

			assert.equal(registry.getStatus('status-twice.eu')?.status, STATUS.ERROR);
			assert.equal(registry.getStatus('status-twice.eu')?.loadFailed, true);
		} finally {
			await fs.rm(shop, { recursive: true, force: true });
			await fs.rm(shopEu, { recursive: true, force: true });
		}
	});

	it("keeps another application's failure on a removed application's key", async () => {
		const root = configUtils.getConfigPath(CONFIG_PARAMS.COMPONENTSROOT);
		componentLoader.TRUSTED_RESOURCE_PLUGINS.statusServedLoadsProbe = {};
		const shop = path.join(root, 'status-under');
		const shopEu = path.join(root, 'status-under.eu');
		await fs.mkdir(path.join(shop, 'node_modules', 'eu'), { recursive: true });
		await fs.writeFile(path.join(shop, 'config.yaml'), 'eu:\n  package: eu\n');
		await fs.writeFile(path.join(shop, 'node_modules', 'eu', 'config.yaml'), 'branchedDatabases: [data]\n');
		try {
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });
			await fs.mkdir(shopEu, { recursive: true });
			await fs.writeFile(path.join(shopEu, 'config.yaml'), 'statusServedLoadsProbe: {}\n');
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });
			assert.equal(registry.getStatus('status-under.eu')?.loadFailed, true, 'precondition');

			await fs.rm(shopEu, { recursive: true, force: true });
			await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });

			assert.equal(registry.getStatus('status-under.eu')?.loadFailed, true);
		} finally {
			await fs.rm(shop, { recursive: true, force: true });
			await fs.rm(shopEu, { recursive: true, force: true });
		}
	});

	it('does not load a failed application again when a later cycle passes non-worker resources', async () => {
		componentLoader.TRUSTED_RESOURCE_PLUGINS.statusServedThrowsProbe = {
			startOnMainThread() {
				throw new Error('threw at load');
			},
		};
		componentLoader.TRUSTED_RESOURCE_PLUGINS.statusServedLoadsProbe = {};
		dir = path.join(configUtils.getConfigPath(CONFIG_PARAMS.COMPONENTSROOT), 'status-served-probe');
		await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(dir, 'config.yaml'), 'statusServedThrowsProbe: {}\n');
		// a node with no worker threads: its main thread runs the plugins it serves
		await componentLoader.loadComponentDirectories(new Map(), { isWorker: true, set() {} });
		assert.equal(registry.getStatus('status-served-probe.statusServedThrowsProbe')?.status, STATUS.ERROR);

		await fs.writeFile(path.join(dir, 'config.yaml'), 'statusServedLoadsProbe: {}\n');
		// an HTTP restart on that node reloads root components with non-worker resources
		await componentLoader.loadComponentDirectories(new Map(), { isWorker: false, set() {} });

		assert.equal(registry.getStatus('status-served-probe.statusServedLoadsProbe'), undefined, 'not loaded again');
		assert.equal(registry.getStatus('status-served-probe.statusServedThrowsProbe')?.status, STATUS.ERROR);
	});
});
