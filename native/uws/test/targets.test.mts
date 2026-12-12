import { platformManifest, publishedFacadeManifest, TARGETS } from '../scripts/targets.mts';
import { isV8Symbol } from '../scripts/v8Symbols.mts';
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

describe('isV8Symbol', () => {
	it('recognizes V8 symbols however they are qualified, on ELF and Mach-O', () => {
		for (const name of [
			'_ZN2v87Isolate10GetCurrentEv',
			'_ZNK2v85Value8IsObjectEv',
			'__ZNK2v85Value8IsObjectEv',
			'_ZNKR2v85Local4ThisEv',
			'_ZTVN2v88internal6ObjectE',
			'_ZThn8_N2v86Object3GetEv',
		]) {
			assert.strictEqual(isV8Symbol(name), true, name);
		}
		for (const name of ['napi_create_object', '_ZN4node10AsyncWrapE', '__ZNSt3__16vectorIiE', '_ZN3fv8E']) {
			assert.strictEqual(isV8Symbol(name), false, name);
		}
	});
});
