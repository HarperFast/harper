import assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
	PRO_DEFAULT_CONFIG,
	PRO_ENTRY,
	packageContractProblems,
	proLock,
	proManifest,
} from '../../build-tools/proPackage.mts';

describe('pro package manifest', () => {
	const root = {
		name: 'harper',
		version: '1.0.0',
		bin: { harper: './dist/bin/harper.js' },
		files: ['dist', '!dist/pro', 'static'],
		imports: { '#src/*': './dist/*.js' },
		exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
		dependencies: { shared: '1.0.0' },
		optionalDependencies: { engine: '2.0.0' },
		devDependencies: { 'pro-only': '2.0.0', 'pro-optional': '5.0.0', 'test-only': '^1.0.0' },
		overrides: { shared: { nested: '1.0.0' } },
	};
	const template = {
		name: '@harperfast/harper-pro',
		productName: 'Harper Pro',
		main: 'dist/bin/harper.js',
		bin: { harper: 'dist/bin/harper.js', harperdb: 'dist/bin/harper.js' },
		files: ['pro/replication/', 'pro/static/'],
		dependencies: { 'pro-only': '2.0.0' },
		optionalDependencies: { 'pro-optional': '5.0.0' },
		peerDependencies: { uws: '20.0.0' },
	};

	it("is harper's package plus pro's identity, files and dependencies, entered through pro's bin", () => {
		const manifest = proManifest(root, template);
		assert.strictEqual(manifest.name, '@harperfast/harper-pro');
		assert.strictEqual(manifest.main, 'dist/bin/harper.js');
		assert.deepStrictEqual(manifest.exports, root.exports);
		assert.deepStrictEqual(manifest.files, ['dist', 'static', 'pro/replication/', 'pro/static/']);
		assert.deepStrictEqual(manifest.harper, { entry: PRO_ENTRY, defaultConfig: PRO_DEFAULT_CONFIG });
		assert.deepStrictEqual(manifest.dependencies, { 'pro-only': '2.0.0', 'shared': '1.0.0' });
		assert.deepStrictEqual(manifest.optionalDependencies, { 'engine': '2.0.0', 'pro-optional': '5.0.0' });
		assert.deepStrictEqual(manifest.devDependencies, { 'test-only': '^1.0.0' });
		assert.deepStrictEqual(manifest.peerDependencies, template.peerDependencies);
		assert.deepStrictEqual(manifest.overrides, root.overrides);
	});

	it("is released at harper's version, which a version left in the template must equal", () => {
		const manifest = proManifest(root, template);
		assert.strictEqual(manifest.version, root.version);
		assert.deepStrictEqual(Object.keys(manifest).slice(0, 3), ['name', 'productName', 'version']);
		assert.deepStrictEqual(proManifest(root, { ...template, version: root.version }), manifest);
		assert.throws(() => proManifest(root, { ...template, version: '0.9.0' }), /must match package\.json \(1\.0\.0\)/);
	});

	it('refuses a pro dependency the one install does not hold at the same spec, or one harper declares', () => {
		assert.throws(() => proManifest(root, { ...template, dependencies: { 'pro-only': '3.0.0' } }), /must match/);
		assert.throws(() => proManifest(root, { ...template, dependencies: { shared: '1.0.0' } }), /redeclares/);
	});

	it("refuses a main or bin other than harper's bin", () => {
		assert.throws(
			() => proManifest(root, { ...template, main: 'dist/pro/bin/harper.js' }),
			/must be dist\/bin\/harper.js/
		);
		assert.throws(() => proManifest(root, { ...template, bin: { harper: 'pro.js' } }), /must be dist\/bin\/harper.js/);
	});

	it("re-roots the lock at pro's manifest", () => {
		const manifest = proManifest(root, template);
		const lock = proLock(
			{
				name: 'harper',
				version: '1.0.0',
				lockfileVersion: 3,
				packages: { '': { name: 'harper' }, 'node_modules/shared': { version: '1.0.0' } },
			},
			manifest
		);
		assert.strictEqual(lock.name, '@harperfast/harper-pro');
		assert.strictEqual(lock.packages[''].name, '@harperfast/harper-pro');
		assert.deepStrictEqual(lock.packages[''].dependencies, manifest.dependencies);
		assert.deepStrictEqual(lock.packages['node_modules/shared'], { version: '1.0.0' });
	});
});

describe('pro package contract check', () => {
	let directory;
	const coreBin = 'dist/bin/harper.js';
	const contract = {
		name: '@harperfast/harper-pro',
		version: '1.0.0',
		main: coreBin,
		bin: { harper: coreBin, harperdb: coreBin },
		exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
		harper: { entry: PRO_ENTRY, defaultConfig: PRO_DEFAULT_CONFIG },
	};

	function archive(manifest, files = {}) {
		rmSync(directory, { recursive: true, force: true });
		const contents = {
			[coreBin]: '',
			'dist/index.js': '',
			'dist/index.d.ts': '',
			[PRO_ENTRY]: '',
			[PRO_DEFAULT_CONFIG]: 'pro: true\n',
			'static/defaultConfig.yaml': 'pro: true\n',
			'dist/bin/harperdb.js': '',
			'studio/web/index.html': '',
			...files,
			'package.json': JSON.stringify(manifest),
		};
		for (const [path, content] of Object.entries(contents)) {
			if (content === undefined) continue;
			mkdirSync(dirname(join(directory, path)), { recursive: true });
			writeFileSync(join(directory, path), content);
		}
		return directory;
	}

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), 'pro-package-contract-'));
	});
	afterEach(() => {
		if (directory) rmSync(directory, { recursive: true, force: true });
	});

	it('accepts an archive that keeps the installed-package contract', () => {
		assert.deepStrictEqual(packageContractProblems(archive(contract), coreBin), []);
	});

	it('names each broken part of the contract', () => {
		const problems = packageContractProblems(
			archive(
				{ ...contract, name: 'harper', bin: { harper: coreBin }, harper: { entry: 'dist/bin/harper.js' } },
				{ 'static/defaultConfig.yaml': 'core: true\n' }
			),
			coreBin
		);
		assert.deepStrictEqual(problems, [
			'name is harper, not @harperfast/harper-pro',
			'bin.harperdb is undefined, not dist/bin/harper.js',
			`harper.entry is dist/bin/harper.js, not ${PRO_ENTRY}`,
			`harper.defaultConfig is undefined, not ${PRO_DEFAULT_CONFIG}`,
		]);
	});

	it('requires the entry and templates on disk, and the Pro template at the provisioning path', () => {
		assert.deepStrictEqual(packageContractProblems(archive(contract, { [PRO_ENTRY]: undefined }), coreBin), [
			`missing ${PRO_ENTRY}`,
		]);
		assert.deepStrictEqual(
			packageContractProblems(archive(contract, { 'static/defaultConfig.yaml': 'core: true\n' }), coreBin),
			['static/defaultConfig.yaml is not the Pro configuration template']
		);
		const { exports: _exports, ...withoutExports } = contract;
		assert.deepStrictEqual(packageContractProblems(archive(withoutExports), coreBin), [
			"exports['.'].default is missing",
			"exports['.'].types is missing",
		]);
	});
});
