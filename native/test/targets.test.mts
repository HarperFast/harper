import { targetFor } from '../lib/addon.ts';
import { platformManifest, TARGETS } from '../scripts/targets.mts';
import { isV8Symbol } from '../scripts/v8Symbols.mts';
import assert from 'node:assert';
import { describe, it } from 'node:test';

describe('platform manifests', () => {
	for (const target of TARGETS) {
		it(`tags the ${target} package with the platform the loader names it for`, () => {
			const manifest = platformManifest(target, '1.2.3');
			assert.strictEqual(manifest.version, '1.2.3');
			assert.strictEqual(manifest.name, `@harperfast/harper-${target}`);
			assert.deepStrictEqual('libc' in manifest, manifest.os[0] === 'linux');
			const musl = 'libc' in manifest && manifest.libc?.[0] === 'musl';
			assert.strictEqual(targetFor(manifest.os[0], manifest.cpu[0], musl), target);
		});
	}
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
