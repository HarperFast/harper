import { currentTarget, locateAddon, platformPackageName } from '../lib/addon.ts';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const LOADER = new URL('../lib/addon.ts', import.meta.url).href;
const name = platformPackageName(currentTarget());

function writeFile(file: string, content: string) {
	mkdirSync(join(file, '..'), { recursive: true });
	writeFileSync(file, content);
}

function writeManifest(directory: string, manifest: object) {
	writeFile(join(directory, 'package.json'), JSON.stringify(manifest));
}

function withTempRoot(run: (root: string) => void) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'harper-addon-')));
	try {
		run(root);
	} finally {
		rmSync(root, { recursive: true });
	}
}

describe('locateAddon', () => {
	it("loads a checkout's own build, never a platform package", () => {
		withTempRoot((root) => {
			writeManifest(root, { name: 'harper', version: '1.2.3' });
			writeFile(join(root, 'native', 'binding.gyp'), '{}');
			writeManifest(join(root, 'node_modules', name), { name, version: '1.2.3' });
			assert.throws(() => locateAddon(root, '1.2.3'), /run npm run build:native/);
			writeFile(join(root, 'native', 'build', 'Release', 'harper.node'), '');
			assert.strictEqual(locateAddon(root, '1.2.3'), join(root, 'native', 'build', 'Release', 'harper.node'));
		});
	});

	it("resolves the platform package at Harper's version", () => {
		withTempRoot((root) => {
			writeManifest(root, { name: '@harperfast/harper-pro', version: '1.2.3' });
			writeManifest(join(root, 'node_modules', name), { name, version: '1.2.3' });
			assert.strictEqual(locateAddon(root, '1.2.3'), join(root, 'node_modules', name, 'harper.node'));
		});
	});

	it('refuses a platform package of another version found in an ancestor node_modules', () => {
		withTempRoot((root) => {
			writeManifest(join(root, 'node_modules', name), { name, version: '1.2.2' });
			const harper = join(root, 'app', 'node_modules', 'harper');
			writeManifest(harper, { name: 'harper', version: '1.2.3' });
			assert.throws(
				() => locateAddon(harper, '1.2.3'),
				new RegExp(`needs ${name}@1\\.2\\.3, but resolved ${name}@1\\.2\\.2`)
			);
		});
	});

	it('names the platform package when none is installed', (t) => {
		withTempRoot((root) => {
			writeManifest(root, { name: 'harper', version: '1.2.3' });
			const env = { ...process.env };
			delete env.NODE_PATH;
			// Global search paths are off and NODE_PATH is unset, but the temp directory's own ancestors
			// can still hold node_modules: when one supplies the package, nothing is missing.
			const ambient = spawnSync(
				process.execPath,
				[
					'--no-global-search-paths',
					'-e',
					`require('node:module').createRequire(${JSON.stringify(join(root, 'package.json'))}).resolve(${JSON.stringify(`${name}/package.json`)})`,
				],
				{ encoding: 'utf8', env, timeout: 30_000 }
			);
			if (ambient.status === 0) {
				t.skip(`an ancestor of ${root} supplies ${name}`);
				return;
			}
			const child = spawnSync(
				process.execPath,
				[
					'--no-global-search-paths',
					'--input-type=module',
					'-e',
					`import { locateAddon } from ${JSON.stringify(LOADER)}; locateAddon(${JSON.stringify(root)}, '1.2.3');`,
				],
				{ encoding: 'utf8', env, timeout: 30_000 }
			);
			assert.notStrictEqual(child.status, 0);
			assert.match(child.stderr, new RegExp(`${name} is not installed`));
		});
	});
});

describe('currentTarget', () => {
	it('names this platform, with a libc suffix only on Linux', () => {
		const target = currentTarget();
		assert(target.startsWith(`${process.platform}-${process.arch}`));
		if (process.platform === 'linux') {
			assert.match(target, /-(glibc|musl)$/);
		} else {
			assert.strictEqual(target, `${process.platform}-${process.arch}`);
		}
	});
});
