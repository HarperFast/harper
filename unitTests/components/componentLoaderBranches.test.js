const assert = require('node:assert');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { join, basename } = require('node:path');
const { tmpdir } = require('node:os');
const { setupTestDBPath } = require('../testUtils.js');
const { ApplicationScope } = require('#src/components/ApplicationScope');
const { loadComponent } = require('#src/components/componentLoader');
const { statusForComponent, internal: statusInternal } = require('#src/components/status/index');
const { Resources } = require('#src/resources/Resources');
const { table, databases } = require('#src/resources/databases');
const { removeBranches } = require('#src/resources/branchDatabase');
const { withSeedLock } = require('#src/resources/dataLoaderHashes');
const { setTimeout: delay } = require('node:timers/promises');
const { bindIsolatedApplicationGlobals, scopedBindings } = require('#src/security/jsLoader');
const { server } = require('#src/server/Server');
const { setMainIsWorker, getWorkerIndex } = require('#src/server/threads/manageThreads');

const BASE = 'loaderbranchbase';
const isLMDB = process.env.HARPER_STORAGE_ENGINE === 'lmdb';

describe('componentLoader branch scope ownership', () => {
	let directory;
	let resources;
	let Source;
	let mainWasWorker;

	before(async () => {
		mainWasWorker = getWorkerIndex() === 0;
		setupTestDBPath();
		setMainIsWorker(true);
		Source = table({
			database: BASE,
			table: 'Records',
			attributes: [{ name: 'id', isPrimaryKey: true }],
		});
		await Source.put({ id: 'seed' });
	});
	after(() => setMainIsWorker(mainWasWorker));

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'loader-branches-'));
		resources = new Resources();
	});

	afterEach(async () => {
		await removeBranches();
		statusInternal.componentStatusRegistry.reset();
		if (directory) await rm(directory, { recursive: true, force: true });
	});

	async function moduleAt(dir, config = '', source = `export { databases } from 'harper';\n`) {
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, 'config.yaml'), `pluginModule: probe.js\nrunOnMainThread: true\n${config}`);
		await writeFile(join(dir, 'probe.js'), source);
	}

	(isLMDB ? it.skip : it)('cancels a base seed waiting on a checkpoint when the component times out', async () => {
		await writeFile(join(directory, 'config.yaml'), "dataLoader:\n  files: 'seed.json'\n  timeout: 500\n");
		await writeFile(
			join(directory, 'seed.json'),
			JSON.stringify({ database: BASE, table: 'Records', records: [{ id: 'delayed' }] })
		);
		const appName = basename(directory);
		const applicationScope = new ApplicationScope(appName, resources, server);
		await withSeedLock(Source.primaryStore.rootStore, async () => {
			const loaded = await loadComponent(directory, resources, 'test', { applicationScope, appName });
			assert.strictEqual(loaded, undefined);
			assert.ok(resources.get(''), 'the timeout must fail the component load');
		});
		// No queued seed may wake after the checkpoint releases its lock.
		await delay(200);
		assert.strictEqual(await Source.get('delayed'), null);
	});

	(isLMDB ? it.skip : it)('prepares a supplied application scope and preserves its map on nested loads', async () => {
		await moduleAt(directory);
		const applicationScope = new ApplicationScope('package-owner', resources, server);
		const parent = await loadComponent(directory, resources, 'test', {
			applicationScope,
			appName: 'package-owner',
			branchedDatabases: [BASE],
		});
		const branches = applicationScope.branches;
		assert.ok(branches?.has(BASE), 'the supplied scope must receive its declared fork');
		const Records = parent.databases[BASE].Records;
		assert.strictEqual(Records, branches.get(BASE).tables.Records);
		assert.ok(await Records.get('seed'));
		assert.notStrictEqual(Records, Source);

		const childDir = join(directory, 'child');
		await moduleAt(childDir);
		const child = await loadComponent(childDir, resources, 'test', {
			applicationScope,
			appName: 'package-owner',
		});
		assert.strictEqual(applicationScope.branches, branches, 'a nested load must not replace the branch map');
		assert.strictEqual(child.databases[BASE].Records, Records);
		await child.databases[BASE].Records.put({ id: 'nested' });
		assert.ok(await Records.get('nested'));
		assert.strictEqual(await Source.get('nested'), null);
	});

	describe('the bare databases and tables globals (harper#3053)', () => {
		const packageExports = require('#src/globals');
		// The published entry is compiled CommonJS; under type stripping this resolves to index.ts, whose exports are constant.
		const compiledEntry = !require.resolve('#src/index').endsWith('.ts');
		let savedGlobals;
		let savedPackageExports;
		beforeEach(() => {
			savedGlobals = { databases: globalThis.databases, tables: globalThis.tables };
			savedPackageExports = { databases: packageExports.databases, tables: packageExports.tables };
		});
		afterEach(() => {
			if (savedGlobals) Object.assign(globalThis, savedGlobals);
			if (savedPackageExports) {
				for (const [name, value] of Object.entries(savedPackageExports))
					packageExports._assignPackageExport(name, value);
			}
		});

		async function loadBranched(appName, mode) {
			await moduleAt(directory, '', 'export const bareDatabases = databases;\n');
			const applicationScope = new ApplicationScope(appName, resources, server);
			if (mode) applicationScope.mode = mode;
			const loaded = await loadComponent(directory, resources, 'test', {
				applicationScope,
				appName,
				branchedDatabases: [BASE],
			});
			return { applicationScope, loaded, Records: applicationScope.branches.get(BASE).tables.Records };
		}

		(isLMDB ? it.skip : it)("resolve to the branch in the application's own dedicated worker", async () => {
			const { applicationScope, Records } = await loadBranched('isolated-owner');
			assert.strictEqual(globalThis.databases, savedGlobals.databases, 'a shared worker keeps the base globals');

			assert.strictEqual(bindIsolatedApplicationGlobals(applicationScope, 'isolated-owner'), true);
			assert.strictEqual(globalThis.databases[BASE].Records, Records);
			assert.strictEqual(globalThis.databases.system, databases.system, 'an unbranched name is the base');
			await globalThis.databases[BASE].Records.put({ id: 'bare' });
			assert.ok(await Records.get('bare'));
			assert.strictEqual(await Source.get('bare'), null);
		});

		(isLMDB ? it.skip : it)(
			"reach the branch through the harper package's exports in the application's own dedicated worker",
			async () => {
				// What a native `require('harper')` from a server bundle gets, loaded before the binding.
				const entry = compiledEntry ? require('#src/index') : undefined;
				const { applicationScope, Records } = await loadBranched('isolated-package');

				assert.strictEqual(bindIsolatedApplicationGlobals(applicationScope, 'isolated-package'), true);
				// assert.ok on identity: a failing strictEqual would print a table class, which this harness cannot survive.
				const views = { 'the globals module': packageExports, 'a copy taken after the binding': { ...packageExports } };
				if (entry) views['the package entry'] = entry;
				for (const [name, exports] of Object.entries(views)) {
					assert.ok(exports.databases[BASE].Records === Records, `${name} must reach the branch`);
					assert.ok(exports.databases.system === databases.system, `${name} must keep the base for an unbranched name`);
					assert.ok(exports.databases === globalThis.databases, `${name} must match the databases global`);
					assert.ok(exports.tables === globalThis.tables, `${name} must match the tables global`);
				}
				await packageExports.databases[BASE].Records.put({ id: 'imported' });
				assert.ok(await Records.get('imported'));
				assert.strictEqual(await Source.get('imported'), null, 'a package import must not write the base');
			}
		);

		(isLMDB ? it.skip : it)("stay the base in another application's dedicated worker", async () => {
			const { applicationScope } = await loadBranched('isolated-other');
			assert.strictEqual(bindIsolatedApplicationGlobals(applicationScope, 'someone-else'), false);
			assert.strictEqual(globalThis.databases, savedGlobals.databases);
			assert.ok(packageExports.databases === savedPackageExports.databases, 'the package exports stay the base');
		});

		(isLMDB ? it.skip : it)(
			'resolve to the branch under the vm loader, which gives the application its own global',
			async () => {
				const { loaded, Records } = await loadBranched('vm-owner', 'vm');
				assert.strictEqual(loaded.bareDatabases[BASE].Records, Records);
				assert.strictEqual(globalThis.databases, savedGlobals.databases, "the thread's global is untouched");
			}
		);
	});

	it('fails before importing a module when its supplied scope cannot prepare the declared branch', async () => {
		await moduleAt(directory);
		const applicationScope = new ApplicationScope('missing-branch', resources, server);
		const loaded = await loadComponent(directory, resources, 'test', {
			applicationScope,
			appName: 'missing-branch',
			branchedDatabases: ['missingbranchdatabase'],
		});
		assert.ok(loaded === undefined, 'the plugin module must never import');
		assert.strictEqual(applicationScope.branches, undefined);
		assert.ok(resources.get(''), 'a failed load must register an error resource');
	});

	it('still refuses branchedDatabases in the application config', async () => {
		await moduleAt(directory, `branchedDatabases: [${BASE}]\n`);
		const applicationScope = new ApplicationScope('misplaced-branch', resources, server);
		assert.strictEqual(await loadComponent(directory, resources, 'test', { applicationScope }), undefined);
		const status = statusForComponent(basename(directory)).get();
		assert.strictEqual(status.status, 'error');
		assert.strictEqual(applicationScope.branches, undefined);
	});

	it('imports with the base binding when a supplied native scope has no branch declaration', async () => {
		await moduleAt(directory, '', 'export const imported = true;\n');
		const applicationScope = new ApplicationScope('unbranched-native', resources, server);
		applicationScope.mode = 'native';
		const loaded = await loadComponent(directory, resources, 'test', { applicationScope });
		assert.strictEqual(resources.size, 0, 'an absent declaration must not fail native loading');
		assert.strictEqual(applicationScope.branches, undefined);
		assert.strictEqual(loaded?.imported, true, 'a native module must import without a branch declaration');
		assert.strictEqual(scopedBindings(applicationScope).databases, databases);
	});
});
