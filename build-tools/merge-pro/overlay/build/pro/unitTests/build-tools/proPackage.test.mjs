import assert from 'node:assert';
import { PRO_DEFAULT_CONFIG, PRO_ENTRY, proLock, proManifest } from '../../build-tools/proPackage.mts';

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
		version: '1.0.0',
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
