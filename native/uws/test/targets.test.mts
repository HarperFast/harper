import { platformManifest, publishedFacadeManifest, TARGETS } from '../scripts/targets.mts';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const { packageNameFor } = createRequire(import.meta.url)(
	'../dist/loadBinding.js'
) as typeof import('../dist/loadBinding.js');
const facade = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

describe('release manifests', () => {
	for (const target of TARGETS) {
		it(`tags the ${target} package with the platform the loader names it for`, () => {
			const manifest = platformManifest(target, facade);
			assert.strictEqual(manifest.version, facade.version);
			assert.deepStrictEqual('libc' in manifest, manifest.os[0] === 'linux');
			const musl = 'libc' in manifest && manifest.libc?.[0] === 'musl';
			assert.strictEqual(packageNameFor(manifest.os[0], manifest.cpu[0], musl), manifest.name);
		});
	}

	it('pins every platform package at the facade version and drops the build scripts', () => {
		const published = publishedFacadeManifest(facade);
		assert.deepStrictEqual(
			published.optionalDependencies,
			Object.fromEntries(TARGETS.map((target) => [platformManifest(target, facade).name, facade.version]))
		);
		assert(!('scripts' in published));
	});
});
