import assert from 'node:assert';
import { stageLock, stageManifest } from '../../build-tools/stage.mts';

describe('pro staged layout manifest', () => {
	const root = {
		name: 'harper',
		version: '1.0.0',
		workspaces: ['pro'],
		dependencies: { shared: '1.0.0' },
		optionalDependencies: { engine: '2.0.0' },
		devDependencies: { 'lib-storage': '3.2.0', 'test-only': '^1.0.0' },
		peerDependencies: { uws: '20.0.0' },
		overrides: { shared: { nested: '1.0.0' } },
	};
	const pro = {
		name: '@harperfast/harper-pro',
		version: '1.0.0',
		dependencies: { 'lib-storage': '3.2.0', 'pro-only': '2.0.0' },
		optionalDependencies: { 'pro-optional': '5.0.0' },
		devDependencies: { 'pro-dev': '1.0.0' },
		peerDependencies: { uws: '20.0.0' },
	};

	it('adds the shared dependencies back and declares no shipped package as a devDependency', () => {
		const manifest = stageManifest(root, pro);
		assert.strictEqual(manifest.name, '@harperfast/harper-pro');
		assert.deepStrictEqual(manifest.dependencies, { 'lib-storage': '3.2.0', 'pro-only': '2.0.0', 'shared': '1.0.0' });
		assert.deepStrictEqual(manifest.optionalDependencies, { 'engine': '2.0.0', 'pro-optional': '5.0.0' });
		assert.deepStrictEqual(manifest.devDependencies, { 'pro-dev': '1.0.0', 'test-only': '^1.0.0' });
		assert.deepStrictEqual(manifest.overrides, root.overrides);
		assert.strictEqual(manifest.workspaces, undefined);
	});

	it('refuses a dependency pro redeclares from the root manifest', () => {
		assert.throws(() => stageManifest(root, { ...pro, dependencies: { shared: '0.9.0' } }), /redeclares shared/);
	});

	it('re-roots the lock at pro and drops the workspace entries', () => {
		const manifest = stageManifest(root, pro);
		const lock = stageLock(
			{
				name: 'harper',
				version: '1.0.0',
				lockfileVersion: 3,
				packages: {
					'': { name: 'harper', version: '1.0.0', workspaces: ['pro'] },
					'pro': { name: '@harperfast/harper-pro', version: '1.0.0' },
					'node_modules/@harperfast/harper-pro': { resolved: 'pro', link: true },
					'node_modules/shared': { version: '1.0.0' },
				},
			},
			manifest
		);
		assert.strictEqual(lock.name, '@harperfast/harper-pro');
		assert.deepStrictEqual(Object.keys(lock.packages), ['', 'node_modules/shared']);
		assert.strictEqual(lock.packages[''].name, '@harperfast/harper-pro');
		assert.deepStrictEqual(lock.packages[''].optionalDependencies, manifest.optionalDependencies);
	});

	it('fails when npm nested a pro dependency where the stage cannot see it', () => {
		assert.throws(
			() =>
				stageLock(
					{ packages: { '': {}, 'pro': {}, 'pro/node_modules/shared': { version: '0.9.0' } } },
					stageManifest(root, pro)
				),
			/nests pro dependencies/
		);
	});
});
