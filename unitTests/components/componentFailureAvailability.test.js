'use strict';

const assert = require('node:assert');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const testUtils = require('../testUtils.js');
testUtils.preTestPrep();

const { loadComponent, loadedPaths, TRUSTED_RESOURCE_PLUGINS } = require('#src/components/componentLoader');
const { ApplicationScope } = require('#src/components/ApplicationScope');
const { server } = require('#src/server/Server');
const { resetResources } = require('#src/resources/Resources');
const configUtils = require('#src/config/configUtils');
const { internal: statusInternal, statusForComponent, lifecycle } = require('#src/components/status/index');
const env = require('#src/utility/environment/environmentManager');
const { CONFIG_PARAMS } = require('#src/utility/hdbTerms');
const status = require('#src/server/status/index');
const { waitFor } = require('../waitFor.js');

const { componentStatusRegistry } = statusInternal;
const PLUGIN_NAME = 'availabilityProbePlugin';
const THROWING_APP = 'availability-throwing-app';
const HANGING_APP = 'availability-hanging-app';

const availability = () => {
	status.resetLoadFailuresCache();
	return status.get({ id: 'availability' });
};

describe('availability with drainOnLoadFailure, through the real loader', () => {
	const behaviors = new Map();
	let tempRoot;
	let resources;
	let releaseHang;
	const originalThreadCount = env.get(CONFIG_PARAMS.THREADS_COUNT);

	before(async () => {
		componentStatusRegistry.reset();
		env.setProperty(CONFIG_PARAMS.STATUS_DRAINONLOADFAILURE, true);
		// This process is the only thread, as with `threads.count: 0`, so main's failures count.
		env.setProperty(CONFIG_PARAMS.THREADS_COUNT, 0);
		tempRoot = mkdtempSync(path.join(tmpdir(), 'harper-availability-drain-'));
		resources = resetResources();
		behaviors.set(THROWING_APP, 'throw');
		behaviors.set(HANGING_APP, new Promise((resolve) => (releaseHang = resolve)));
		TRUSTED_RESOURCE_PLUGINS[PLUGIN_NAME] = {
			handleApplication(scope) {
				const behavior = behaviors.get(scope.appName);
				if (behavior === 'throw') throw new Error('synthetic component load failure');
				return behavior;
			},
		};
		await status.set({ id: 'availability', status: 'Available' });
	});

	after(async () => {
		releaseHang?.();
		delete TRUSTED_RESOURCE_PLUGINS[PLUGIN_NAME];
		componentStatusRegistry.reset();
		env.setProperty(CONFIG_PARAMS.STATUS_DRAINONLOADFAILURE, undefined);
		env.setProperty(CONFIG_PARAMS.THREADS_COUNT, originalThreadCount);
		status.resetLoadFailuresCache();
		await status.clear({ id: 'availability' });
		if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
	});

	function load(appName, timeout) {
		const dir = path.join(tempRoot, appName);
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, 'config.yaml'), `${PLUGIN_NAME}:\n  timeout: ${timeout}\n`);
		for (const key of loadedPaths.keys()) if (key.endsWith(appName)) loadedPaths.delete(key);
		return loadComponent(dir, resources, 'test-origin', { isRoot: false, appName });
	}

	async function assertDrainedBy(appName, failurePattern) {
		const recorded = componentStatusRegistry.getStatus(`${appName}.${PLUGIN_NAME}`);
		assert.strictEqual(recorded?.loadFailed, true, `fixture guard: ${appName} must fail through the loader`);
		assert.match(String(recorded.error?.message ?? recorded.message), failurePattern);
		const result = await availability();
		assert.strictEqual(result?.status, 'Unavailable');
		assert.match(result.message, new RegExp(`${appName}\\.${PLUGIN_NAME}`));
	}

	it('a component load that throws takes the node out of Available', async () => {
		await load(THROWING_APP, 30000);
		await assertDrainedBy(THROWING_APP, /synthetic component load failure/);
	});

	it('a component load that hangs into its timeout takes the node out of Available', async () => {
		await load(HANGING_APP, 500);
		await assertDrainedBy(HANGING_APP, /timed out/);
	});

	it('stays out after a timed-out component reports itself healthy', async () => {
		statusForComponent(`${HANGING_APP}.${PLUGIN_NAME}`).healthy('background start finished');
		const result = await availability();
		assert.strictEqual(result?.status, 'Unavailable');
		assert.match(result.message, new RegExp(`${HANGING_APP}\\.${PLUGIN_NAME}`));
	});

	it('stays out while a retry is still loading, and returns once every component loads', async () => {
		let releaseRetry;
		behaviors.set(THROWING_APP, new Promise((resolve) => (releaseRetry = resolve)));
		const retry = load(THROWING_APP, 30000);
		await waitFor(() => componentStatusRegistry.getStatus(`${THROWING_APP}.${PLUGIN_NAME}`)?.status === 'loading', {
			timeout: 5000,
			message: 'the retry must reach its loading state',
		});
		assert.strictEqual((await availability())?.status, 'Unavailable');

		releaseRetry();
		await retry;
		releaseHang();
		behaviors.delete(HANGING_APP);
		await load(HANGING_APP, 30000);
		assert.strictEqual((await availability())?.status, 'Available');
	});

	it('returns once an application whose env gate failed loads again', async () => {
		const appName = 'availability-env-gated-app';
		const variable = 'HARPER_AVAILABILITY_DRAIN_TEST_REQUIRED';
		const dir = path.join(tempRoot, appName);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			path.join(dir, 'config.yaml'),
			`env:\n  ${variable}:\n    required: true\n${PLUGIN_NAME}:\n  timeout: 30000\n`
		);
		const loadApp = () => {
			for (const key of loadedPaths.keys()) if (key.endsWith(appName)) loadedPaths.delete(key);
			return loadComponent(dir, resources, 'test-origin', { isRoot: false, appName });
		};
		delete process.env[variable];
		try {
			await loadApp();
			assert.strictEqual(
				componentStatusRegistry.getStatus(appName)?.loadFailed,
				true,
				'fixture guard: the env gate fails'
			);
			assert.strictEqual((await availability())?.status, 'Unavailable');

			process.env[variable] = 'set';
			await loadApp();
			assert.notStrictEqual(componentStatusRegistry.getStatus(appName)?.loadFailed, true);
			assert.strictEqual((await availability())?.status, 'Available');
		} finally {
			delete process.env[variable];
		}
	});

	it("a nested package load does not clear another application's failure, and an emptied config does", async () => {
		const appName = 'availability-collision-app';
		const variable = 'HARPER_AVAILABILITY_DRAIN_TEST_COLLISION';
		const dir = path.join(tempRoot, appName);
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, 'config.yaml'), `env:\n  ${variable}:\n    required: true\n`);
		const nestedDir = path.join(tempRoot, 'other-app', 'node_modules', appName);
		mkdirSync(nestedDir, { recursive: true });
		writeFileSync(path.join(nestedDir, 'config.yaml'), `${PLUGIN_NAME}:\n  timeout: 30000\n`);
		const forget = (name) => {
			for (const key of loadedPaths.keys()) if (key.endsWith(name)) loadedPaths.delete(key);
		};
		delete process.env[variable];
		forget(appName);
		await loadComponent(dir, resources, 'test-origin', { isRoot: false, appName });
		assert.strictEqual(componentStatusRegistry.getStatus(appName)?.loadFailed, true, 'fixture guard');

		await loadComponent(nestedDir, resources, 'test-origin', {
			isRoot: false,
			appName: 'other-app',
			statusName: `other-app.${appName}`,
			applicationScope: new ApplicationScope(appName, resources, server, false),
		});
		assert.strictEqual(componentStatusRegistry.getStatus(appName)?.loadFailed, true);
		assert.strictEqual((await availability())?.status, 'Unavailable');

		writeFileSync(path.join(dir, 'config.yaml'), '');
		forget(appName);
		await loadComponent(dir, resources, 'test-origin', { isRoot: false, appName });
		assert.notStrictEqual(componentStatusRegistry.getStatus(appName)?.loadFailed, true);
		assert.strictEqual((await availability())?.status, 'Available');
	});

	it('drains on a nested package failure under its parent.package name', async () => {
		const parent = 'availability-nesting-app';
		const nestedDir = path.join(tempRoot, parent, 'node_modules', 'broken-nested');
		mkdirSync(nestedDir, { recursive: true });
		writeFileSync(
			path.join(nestedDir, 'config.yaml'),
			`env:\n  HARPER_AVAILABILITY_DRAIN_TEST_NESTED:\n    required: true\n`
		);
		for (const key of loadedPaths.keys()) if (key.endsWith('broken-nested')) loadedPaths.delete(key);
		delete process.env.HARPER_AVAILABILITY_DRAIN_TEST_NESTED;
		await loadComponent(nestedDir, resources, 'test-origin', {
			isRoot: false,
			appName: parent,
			statusName: `${parent}.broken-nested`,
			applicationScope: new ApplicationScope(parent, resources, server, false),
		});
		assert.strictEqual(componentStatusRegistry.getStatus(`${parent}.broken-nested`)?.loadFailed, true);
		assert.strictEqual(componentStatusRegistry.getStatus('broken-nested'), undefined, 'not under the bare name');
		const result = await availability();
		assert.strictEqual(result?.status, 'Unavailable');
		assert.match(result.message, new RegExp(`${parent}\\.broken-nested`));

		lifecycle.retired(parent);
		assert.strictEqual((await availability())?.status, 'Available', 'a retired application no longer drains');
	});

	it("an application named like another's nested package does not clear that package's failure", async () => {
		const parent = 'availability-shop';
		const variable = 'HARPER_AVAILABILITY_DRAIN_TEST_COLLIDING';
		const nestedDir = path.join(tempRoot, parent, 'node_modules', 'eu');
		mkdirSync(nestedDir, { recursive: true });
		writeFileSync(path.join(nestedDir, 'config.yaml'), `env:\n  ${variable}:\n    required: true\n`);
		const collidingDir = path.join(tempRoot, `${parent}.eu`);
		mkdirSync(collidingDir, { recursive: true });
		writeFileSync(path.join(collidingDir, 'config.yaml'), `${PLUGIN_NAME}:\n  timeout: 30000\n`);
		for (const key of loadedPaths.keys()) if (key.endsWith('eu')) loadedPaths.delete(key);
		delete process.env[variable];

		await loadComponent(nestedDir, resources, 'test-origin', {
			isRoot: false,
			appName: parent,
			statusName: `${parent}.eu`,
			applicationScope: new ApplicationScope(parent, resources, server, false),
		});
		assert.strictEqual(componentStatusRegistry.getStatus(`${parent}.eu`)?.loadFailed, true, 'fixture guard');

		await loadComponent(collidingDir, resources, 'test-origin', { isRoot: false, appName: `${parent}.eu` });
		assert.strictEqual(componentStatusRegistry.getStatus(`${parent}.eu`)?.loadFailed, true);
		assert.strictEqual((await availability())?.status, 'Unavailable');
	});

	it("an application named like another's nested package does not clear that failure once a later report replaced it", async () => {
		const parent = 'availability-kiosk';
		const variable = 'HARPER_AVAILABILITY_DRAIN_TEST_RELABELLED';
		const nestedDir = path.join(tempRoot, parent, 'node_modules', 'eu');
		mkdirSync(nestedDir, { recursive: true });
		writeFileSync(path.join(nestedDir, 'config.yaml'), `env:\n  ${variable}:\n    required: true\n`);
		const collidingDir = path.join(tempRoot, `${parent}.eu`);
		mkdirSync(collidingDir, { recursive: true });
		writeFileSync(path.join(collidingDir, 'config.yaml'), `${PLUGIN_NAME}:\n  timeout: 30000\n`);
		for (const key of loadedPaths.keys()) if (key.includes(parent)) loadedPaths.delete(key);
		delete process.env[variable];

		await loadComponent(nestedDir, resources, 'test-origin', {
			isRoot: false,
			appName: parent,
			statusName: `${parent}.eu`,
			applicationScope: new ApplicationScope(parent, resources, server, false),
		});
		assert.strictEqual(componentStatusRegistry.getStatus(`${parent}.eu`)?.loadFailed, true, 'fixture guard');
		// any later report on the key, such as a component's own, replaces the failure's revision
		statusForComponent(`${parent}.eu`).healthy('reported by a component');

		await loadComponent(collidingDir, resources, 'test-origin', { isRoot: false, appName: `${parent}.eu` });
		assert.strictEqual(componentStatusRegistry.getStatus(`${parent}.eu`)?.loadFailed, true);
		assert.strictEqual((await availability())?.status, 'Unavailable');
	});

	// The package is found by its key, so the if-installed case runs once `eu` is gone. A control application with no
	// colliding failure shows each case reaches its own site; the colliding load leaves the failure as it stands.
	async function loadCollidingPackage(parent) {
		for (const application of [parent, `${parent}-control`]) {
			const parentDir = path.join(tempRoot, application);
			mkdirSync(path.join(parentDir, 'node_modules', 'eu'), { recursive: true });
			writeFileSync(path.join(parentDir, 'node_modules', 'eu', 'config.yaml'), '');
		}
		const standing = componentStatusRegistry.getStatus(`${parent}.eu`);
		for (const [loadComponentOption, written] of [
			['always', /processed/],
			['dev-only', /skipped \(dev-only\)/],
			['if-installed', /skipped \(not installed\)/],
		]) {
			for (const application of [parent, `${parent}-control`]) {
				const parentDir = path.join(tempRoot, application);
				if (loadComponentOption === 'if-installed')
					rmSync(path.join(parentDir, 'node_modules'), { recursive: true, force: true });
				writeFileSync(
					path.join(parentDir, 'config.yaml'),
					`eu:\n  package: eu\n  loadComponent: ${loadComponentOption}\n`
				);
				for (const key of loadedPaths.keys()) if (key.endsWith(application)) loadedPaths.delete(key);
				await loadComponent(parentDir, resources, 'test-origin', { isRoot: false, appName: application });
			}
			const control = componentStatusRegistry.getStatus(`${parent}-control.eu`);
			assert.match(String(control?.message), written, 'fixture guard: the case reaches its own site');
			const recorded = componentStatusRegistry.getStatus(`${parent}.eu`);
			assert.strictEqual(recorded?.lastChecked, standing.lastChecked, `after a ${loadComponentOption} package`);
			assert.strictEqual(recorded?.loadFailed, true, `after a ${loadComponentOption} package`);
			const result = await availability();
			assert.strictEqual(result?.status, 'Unavailable');
			assert.match(result.message, new RegExp(`${parent}\\.eu`));
		}
	}

	it("a nested package named like another application does not clear that application's failure", async () => {
		const parent = 'availability-mall';
		const variable = 'HARPER_AVAILABILITY_DRAIN_TEST_COLLIDING_APP';
		const collidingDir = path.join(tempRoot, `${parent}.eu`);
		mkdirSync(collidingDir, { recursive: true });
		writeFileSync(path.join(collidingDir, 'config.yaml'), `env:\n  ${variable}:\n    required: true\n`);
		for (const key of loadedPaths.keys()) if (key.includes(parent)) loadedPaths.delete(key);
		delete process.env[variable];

		await loadComponent(collidingDir, resources, 'test-origin', { isRoot: false, appName: `${parent}.eu` });
		assert.strictEqual(componentStatusRegistry.getStatus(`${parent}.eu`)?.loadFailed, true, 'fixture guard');
		await loadCollidingPackage(parent);
	});

	// Main never loads an isolated application, so its load of that key is always another application's.
	it("a nested package named like an isolated application does not clear that application's worker failure", async () => {
		const parent = 'availability-depot';
		lifecycle.dedicatedWorkerFailed(`${parent}.eu`, new Error('synthetic dedicated worker failure'));
		await loadCollidingPackage(parent);
		assert.strictEqual(componentStatusRegistry.getStatus(`${parent}.eu`)?.loadFailedOnWorker, true);
	});

	it('stays out when a root-config package application fails as a whole', async () => {
		const root = path.join(tempRoot, 'root');
		const packageDir = path.join(root, 'components', 'broken-package-app');
		mkdirSync(path.join(packageDir, 'config.yaml'), { recursive: true });
		writeFileSync(path.join(root, 'harper-config.yaml'), '');
		// Swapped in place: the native lane loads configUtils as an ES module, whose exports cannot be reassigned.
		const rootConfig = configUtils.getConfigObj();
		const savedRootConfig = { ...rootConfig };
		const replaceRootConfig = (entries) => {
			for (const key of Object.keys(rootConfig)) delete rootConfig[key];
			Object.assign(rootConfig, entries);
		};
		replaceRootConfig({ 'broken-package-app': { package: 'broken-package-app' } });
		try {
			await loadComponent(root, resources, 'test-origin', { isRoot: true });
		} finally {
			replaceRootConfig(savedRootConfig);
		}
		assert.strictEqual(componentStatusRegistry.getStatus('broken-package-app')?.loadFailed, true);
		const result = await availability();
		assert.strictEqual(result?.status, 'Unavailable');
		assert.match(result.message, /broken-package-app/);
	});
});
