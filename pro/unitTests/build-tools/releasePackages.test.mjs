import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// The release flow's archive checks (.github/scripts/release-packages.sh), on archives shaped like the
// three a merged tree releases. They live with pro's tests because their fixtures name pro's build output.
const script = resolve(import.meta.dirname, '../../../.github/scripts/release-packages.sh');

let dir;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'release-packages-'));
});
afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function run(args) {
	return spawnSync('bash', [script, ...args], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
}

describe('release-packages.sh', function () {
	const version = '1.2.0';

	// An archive laid out as npm packs it, under package/.
	function archive(file, files) {
		const staging = join(dir, `staging-${Math.random().toString(36).slice(2)}`);
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(staging, 'package', path)), { recursive: true });
			writeFileSync(join(staging, 'package', path), typeof content === 'string' ? content : JSON.stringify(content));
		}
		execFileSync('tar', ['-czf', file, '-C', staging, 'package']);
		rmSync(staging, { recursive: true, force: true });
	}

	const proContract = {
		name: '@harperfast/harper-pro',
		version,
		main: 'dist/bin/harper.js',
		bin: { harper: 'dist/bin/harper.js', harperdb: 'dist/bin/harper.js' },
		exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
		harper: { entry: 'dist/pro/bin/harper.js', defaultConfig: 'pro/static/defaultConfig.yaml' },
	};
	function proFiles(manifest = proContract, extra = {}) {
		return {
			'package.json': manifest,
			'dist/bin/harper.js': '',
			'dist/bin/harperdb.js': '',
			'dist/index.js': '',
			'dist/index.d.ts': '',
			'dist/pro/bin/harper.js': '',
			'pro/static/defaultConfig.yaml': 'pro: true\n',
			'static/defaultConfig.yaml': 'pro: true\n',
			'studio/web/index.html': '',
			...extra,
		};
	}

	// A release directory with harper, its alias and (unless coreOnly) Harper Pro.
	function packages({ coreOnly = false, harperFiles = {}, pro = proFiles() } = {}) {
		const out = join(dir, 'release-packages');
		mkdirSync(out, { recursive: true });
		archive(join(out, `harper-${version}.tgz`), {
			'package.json': { name: 'harper', version, bin: { harper: './dist/bin/harper.js' } },
			'dist/bin/harper.js': '',
			...harperFiles,
		});
		const alias = run(['alias', join(out, `harper-${version}.tgz`), join(out, `harperfast-harper-${version}.tgz`)]);
		assert.strictEqual(alias.status, 0, alias.stderr);
		if (!coreOnly) archive(join(out, `harperfast-harper-pro-${version}.tgz`), pro);
		return out;
	}

	it('accepts the three archives of a merged tree and the two of a core-only tree', () => {
		const merged = run(['verify', packages(), version, 'true']);
		assert.strictEqual(merged.status, 0, merged.stderr);
		rmSync(join(dir, 'release-packages'), { recursive: true });
		const core = run(['verify', packages({ coreOnly: true }), version, 'false']);
		assert.strictEqual(core.status, 0, core.stderr);
	});

	it('makes the alias harper with only its name changed', () => {
		const out = packages({ coreOnly: true });
		const extracted = join(dir, 'alias');
		mkdirSync(extracted);
		execFileSync('tar', ['-xzf', join(out, `harperfast-harper-${version}.tgz`), '-C', extracted]);
		assert.deepStrictEqual(JSON.parse(readFileSync(join(extracted, 'package/package.json'), 'utf8')), {
			name: '@harperfast/harper',
			version,
			bin: { harper: './dist/bin/harper.js' },
		});
	});

	it('refuses Pro files in the harper archive', () => {
		for (const leaked of ['pro/replication/replicator.js', 'dist/pro/bin/harper.js']) {
			rmSync(join(dir, 'release-packages'), { recursive: true, force: true });
			const result = run(['verify', packages({ harperFiles: { [leaked]: '' } }), version, 'true']);
			assert.strictEqual(result.status, 1, `${leaked} was accepted`);
			assert.match(result.stderr, new RegExp(`must not contain pro files[\\s\\S]*${leaked}`));
		}
	});

	it('refuses archives at different versions, a missing or extra archive, and a broken Pro contract', () => {
		const skew = run(['verify', packages({ pro: proFiles({ ...proContract, version: '1.1.0' }) }), version, 'true']);
		assert.strictEqual(skew.status, 1);
		assert.match(skew.stderr, /harperfast-harper-pro-1\.2\.0\.tgz is version 1\.1\.0, not 1\.2\.0/);

		rmSync(join(dir, 'release-packages'), { recursive: true });
		const out = packages({ coreOnly: true });
		const missing = run(['verify', out, version, 'true']);
		assert.strictEqual(missing.status, 1);
		assert.match(
			missing.stderr,
			/expected \[harper-1\.2\.0\.tgz harperfast-harper-1\.2\.0\.tgz harperfast-harper-pro-1\.2\.0\.tgz\]/
		);
		writeFileSync(join(out, 'stray-1.2.0.tgz'), '');
		assert.strictEqual(run(['verify', out, version, 'false']).status, 1);

		rmSync(join(dir, 'release-packages'), { recursive: true });
		const contract = run([
			'verify',
			packages({
				pro: proFiles({
					...proContract,
					harper: { entry: 'dist/bin/harper.js', defaultConfig: 'pro/static/defaultConfig.yaml' },
				}),
			}),
			version,
			'true',
		]);
		assert.strictEqual(contract.status, 1);
		assert.match(contract.stderr, /breaks the package contract[\s\S]*harper\.entry is dist\/bin\/harper\.js/);
	});

	it('refuses an alias that differs from harper beyond its name', () => {
		const out = packages({ coreOnly: true });
		archive(join(out, `harperfast-harper-${version}.tgz`), {
			'package.json': { name: '@harperfast/harper', version, bin: { harper: './dist/bin/harper.js' } },
			'dist/bin/harper.js': 'changed',
		});
		const result = run(['verify', out, version, 'false']);
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /holds files that differ/);
	});

	it('compares the alias with harper down to its bundled manifests', () => {
		const out = packages({ coreOnly: true, harperFiles: { 'node_modules/dep/package.json': { version: '1.0.0' } } });
		archive(join(out, `harperfast-harper-${version}.tgz`), {
			'package.json': { name: '@harperfast/harper', version, bin: { harper: './dist/bin/harper.js' } },
			'dist/bin/harper.js': '',
			'node_modules/dep/package.json': { version: '2.0.0' },
		});
		const result = run(['verify', out, version, 'false']);
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /holds files that differ/);
	});

	it('binds the archives to their commit and bytes through the manifest', () => {
		const out = packages();
		const commit = 'a'.repeat(40);
		assert.strictEqual(run(['manifest', out, version, commit, 'true']).status, 0);
		const manifest = JSON.parse(readFileSync(join(out, 'release-manifest.json'), 'utf8'));
		const harper = readFileSync(join(out, `harper-${version}.tgz`));
		assert.deepStrictEqual(manifest.files[`harper-${version}.tgz`], {
			name: 'harper',
			sha256: createHash('sha256').update(harper).digest('hex'),
			integrity: `sha512-${createHash('sha512').update(harper).digest('base64')}`,
		});
		assert.strictEqual(manifest.files[`harperfast-harper-pro-${version}.tgz`].name, '@harperfast/harper-pro');
		assert.strictEqual(run(['check-manifest', out, version, commit, 'true']).status, 0);

		const otherCommit = run(['check-manifest', out, version, 'b'.repeat(40), 'true']);
		assert.strictEqual(otherCommit.status, 1);
		assert.match(otherCommit.stderr, /were built from a{40}, not b{40}/);
		writeFileSync(join(out, `harperfast-harper-${version}.tgz`), 'replaced');
		const replaced = run(['check-manifest', out, version, commit, 'true']);
		assert.strictEqual(replaced.status, 1);
		assert.match(replaced.stderr, /harperfast-harper-1\.2\.0\.tgz does not match the manifest/);
	});
});
