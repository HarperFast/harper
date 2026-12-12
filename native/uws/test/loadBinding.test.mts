import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { locatePlatformBinding, platformPackageName } =
	require('../dist/loadBinding.js') as typeof import('../dist/loadBinding.js');
const LOADER = fileURLToPath(new URL('../dist/loadBinding.js', import.meta.url));

function writeManifest(directory: string, manifest: object) {
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest));
}

function withTempRoot(run: (root: string) => void) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'uws-locate-')));
	try {
		run(root);
	} finally {
		rmSync(root, { recursive: true });
	}
}

describe('locatePlatformBinding', () => {
	it('resolves the platform package at the facade version', () => {
		withTempRoot((root) => {
			writeManifest(root, { name: '@harperfast/uws', version: '1.2.3' });
			const prebuilt = join(root, 'node_modules', platformPackageName());
			writeManifest(prebuilt, { name: platformPackageName(), version: '1.2.3' });
			assert.strictEqual(locatePlatformBinding(root), join(prebuilt, 'uws.node'));
		});
	});

	it('refuses a platform package of another version found in an ancestor node_modules', () => {
		withTempRoot((root) => {
			writeManifest(join(root, 'node_modules', platformPackageName()), {
				name: platformPackageName(),
				version: '1.2.2',
			});
			const facade = join(root, 'app', 'node_modules', '@harperfast', 'uws');
			writeManifest(facade, { name: '@harperfast/uws', version: '1.2.3' });
			assert.throws(
				() => locatePlatformBinding(facade),
				new RegExp(`needs ${platformPackageName()}@1\\.2\\.3, but resolved ${platformPackageName()}@1\\.2\\.2`)
			);
		});
	});

	it('names the platform package when none is installed', (t) => {
		withTempRoot((root) => {
			writeManifest(root, { name: '@harperfast/uws', version: '1.2.3' });
			const env = { ...process.env };
			delete env.NODE_PATH;
			// Global search paths are off and NODE_PATH is unset, but the temp directory's own ancestors
			// can still hold node_modules: when one supplies the package, nothing is missing.
			const ambient = spawnSync(
				process.execPath,
				[
					'--no-global-search-paths',
					'-e',
					`require('node:module').createRequire(${JSON.stringify(join(root, 'package.json'))}).resolve(${JSON.stringify(`${platformPackageName()}/package.json`)})`,
				],
				{ encoding: 'utf8', env, timeout: 30_000 }
			);
			if (ambient.status === 0) {
				t.skip(`an ancestor of ${root} supplies ${platformPackageName()}`);
				return;
			}
			const child = spawnSync(
				process.execPath,
				[
					'--no-global-search-paths',
					'-e',
					`require(${JSON.stringify(LOADER)}).locatePlatformBinding(${JSON.stringify(root)})`,
				],
				{ encoding: 'utf8', env, timeout: 30_000 }
			);
			assert.notStrictEqual(child.status, 0);
			assert.match(child.stderr, new RegExp(`${platformPackageName()} is not installed`));
		});
	});
});

describe('platformPackageName', () => {
	it('names this platform, with a libc suffix only on Linux', () => {
		const name = platformPackageName();
		assert(name.startsWith(`@harperfast/uws-${process.platform}-${process.arch}`));
		if (process.platform === 'linux') {
			assert.match(name, /-(glibc|musl)$/);
		} else {
			assert.strictEqual(name, `@harperfast/uws-${process.platform}-${process.arch}`);
		}
	});
});
