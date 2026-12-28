import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { TARGETS } from '../../../native/lib/addon.ts';
import { platformManifest } from '../../../native/scripts/targets.mts';

// The release flow's archive checks (.github/scripts/release-packages.sh), on archives shaped like the
// three a merged tree releases. They live with pro's tests because their fixtures name pro's build output.
const script = resolve(import.meta.dirname, '../../../.github/scripts/release-packages.sh');

let dir;

function run(args, env = {}) {
	return spawnSync('bash', [script, ...args], {
		cwd: dir,
		env: { ...process.env, ...env },
		encoding: 'utf8',
		timeout: 60_000,
	});
}

describe('release-packages.sh', function () {
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'release-packages-'));
	});
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	});

	const version = '1.2.0';
	const commit = 'a'.repeat(40);
	const nativePins = Object.fromEntries(TARGETS.map((target) => [`@harperfast/harper-${target}`, version]));
	const platformArchives = TARGETS.map((target) => `harperfast-harper-${target}-${version}.tgz`);
	const platformRepository = platformManifest(TARGETS[0], version).repository;
	const repository = { type: 'git', url: platformRepository.url };
	function platformFiles(target, extra = {}) {
		const [os, cpu, libc] = target.split('-');
		return {
			'package.json': {
				name: `@harperfast/harper-${target}`,
				version,
				os: [os],
				cpu: [cpu],
				...(libc ? { libc: [libc] } : {}),
				repository: platformRepository,
				gitHead: commit,
			},
			'harper.node': '',
			'LICENSE': '',
			'NOTICE': '',
			...extra,
		};
	}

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
		repository,
		main: 'dist/bin/harper.js',
		bin: { harper: 'dist/bin/harper.js', harperdb: 'dist/bin/harper.js' },
		exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
		harper: { entry: 'dist/pro/bin/harper.js', defaultConfig: 'pro/static/defaultConfig.yaml' },
		optionalDependencies: nativePins,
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

	// A release directory with the platform packages, harper, its alias and (unless coreOnly) Harper Pro.
	function packages({
		coreOnly = false,
		harperFiles = {},
		pro = proFiles(),
		harperPins = nativePins,
		harperRepository = repository,
		platforms = {},
	} = {}) {
		const out = join(dir, 'release-packages');
		mkdirSync(out, { recursive: true });
		for (const target of TARGETS) {
			archive(join(out, `harperfast-harper-${target}-${version}.tgz`), platforms[target] ?? platformFiles(target));
		}
		archive(join(out, `harper-${version}.tgz`), {
			'package.json': {
				name: 'harper',
				version,
				repository: harperRepository,
				bin: { harper: './dist/bin/harper.js' },
				optionalDependencies: harperPins,
			},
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
			repository,
			bin: { harper: './dist/bin/harper.js' },
			optionalDependencies: nativePins,
		});
	});

	it('refuses an archive that names another repository, which npm would refuse to sign', () => {
		for (const named of [null, { type: 'git', url: 'https://github.com/harperfast/harper.git' }]) {
			rmSync(join(dir, 'release-packages'), { recursive: true, force: true });
			const result = run(['verify', packages({ harperRepository: named }), version, 'true']);
			assert.strictEqual(result.status, 1, `${JSON.stringify(named)} was accepted`);
			assert.match(
				result.stderr,
				/harper-1\.2\.0\.tgz names repository '[^']*', not git\+https:\/\/github\.com\/HarperFast\/harper\.git/
			);
		}
	});

	it('refuses Pro and native files in the harper archive', () => {
		for (const leaked of ['pro/replication/replicator.js', 'dist/pro/bin/harper.js', 'native/lib/uws.ts']) {
			rmSync(join(dir, 'release-packages'), { recursive: true, force: true });
			const result = run(['verify', packages({ harperFiles: { [leaked]: '' } }), version, 'true']);
			assert.strictEqual(result.status, 1, `${leaked} was accepted`);
			assert.match(result.stderr, new RegExp(`must not contain pro/ or native/ files[\\s\\S]*${leaked}`));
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
			/expected \[harper-1\.2\.0\.tgz harperfast-harper-1\.2\.0\.tgz [^\]]*harperfast-harper-pro-1\.2\.0\.tgz/
		);
		assert.match(missing.stderr, /expected \[[^\]]*harperfast-harper-linux-x64-musl-1\.2\.0\.tgz/);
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

	it('refuses a release without a platform package, or whose main packages pin them otherwise', () => {
		const out = packages();
		rmSync(join(out, `harperfast-harper-win32-x64-${version}.tgz`));
		const missing = run(['verify', out, version, 'true']);
		assert.strictEqual(missing.status, 1);
		assert.match(missing.stderr, /expected \[[^\]]*harperfast-harper-win32-x64-1\.2\.0\.tgz/);

		rmSync(join(dir, 'release-packages'), { recursive: true });
		const { '@harperfast/harper-win32-x64': _dropped, ...partial } = nativePins;
		const unpinned = run(['verify', packages({ harperPins: partial }), version, 'true']);
		assert.strictEqual(unpinned.status, 1);
		assert.match(unpinned.stderr, /harper-1\.2\.0\/package\.json does not pin exactly the platform packages/);

		rmSync(join(dir, 'release-packages'), { recursive: true });
		const skewed = run([
			'verify',
			packages({
				pro: proFiles({
					...proContract,
					optionalDependencies: { ...nativePins, '@harperfast/harper-darwin-x64': '1.1.0' },
				}),
			}),
			version,
			'true',
		]);
		assert.strictEqual(skewed.status, 1);
		assert.match(skewed.stderr, /harper-pro-1\.2\.0\/package\.json does not pin exactly the platform packages/);
	});

	it('refuses a platform package built from another commit than the release', () => {
		const otherBuild = platformFiles('darwin-x64');
		otherBuild['package.json'].gitHead = 'c'.repeat(40);
		const out = packages({ platforms: { 'darwin-x64': otherBuild } });
		const result = run(['manifest', out, version, commit, 'true']);
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /the darwin-x64 archive was built from c{40}, not a{40}/);
	});

	it('refuses a platform package with other files or for another platform', () => {
		const extra = run([
			'verify',
			packages({ platforms: { 'linux-x64-glibc': platformFiles('linux-x64-glibc', { 'index.js': '' }) } }),
			version,
			'true',
		]);
		assert.strictEqual(extra.status, 1);
		assert.match(extra.stderr, /the linux-x64-glibc archive holds/);

		rmSync(join(dir, 'release-packages'), { recursive: true });
		const wrongLibc = platformFiles('linux-x64-musl');
		wrongLibc['package.json'].libc = ['glibc'];
		const result = run(['verify', packages({ platforms: { 'linux-x64-musl': wrongLibc } }), version, 'true']);
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /the linux-x64-musl archive is not limited to linux-x64-musl/);
	});

	it('refuses an alias that differs from harper beyond its name', () => {
		const out = packages({ coreOnly: true });
		archive(join(out, `harperfast-harper-${version}.tgz`), {
			'package.json': {
				name: '@harperfast/harper',
				version,
				repository,
				bin: { harper: './dist/bin/harper.js' },
				optionalDependencies: nativePins,
			},
			'dist/bin/harper.js': 'changed',
		});
		const result = run(['verify', out, version, 'false']);
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /holds files that differ/);
	});

	it('compares the alias with harper down to its bundled manifests', () => {
		const out = packages({ coreOnly: true, harperFiles: { 'node_modules/dep/package.json': { version: '1.0.0' } } });
		archive(join(out, `harperfast-harper-${version}.tgz`), {
			'package.json': {
				name: '@harperfast/harper',
				version,
				repository,
				bin: { harper: './dist/bin/harper.js' },
				optionalDependencies: nativePins,
			},
			'dist/bin/harper.js': '',
			'node_modules/dep/package.json': { version: '2.0.0' },
		});
		const result = run(['verify', out, version, 'false']);
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /holds files that differ/);
	});

	it('binds the archives to their commit and bytes through the manifest', () => {
		const out = packages();
		assert.strictEqual(run(['manifest', out, version, commit, 'true']).status, 0);
		const manifest = JSON.parse(readFileSync(join(out, 'release-manifest.json'), 'utf8'));
		const harper = readFileSync(join(out, `harper-${version}.tgz`));
		assert.deepStrictEqual(manifest.files[`harper-${version}.tgz`], {
			name: 'harper',
			sha256: createHash('sha256').update(harper).digest('hex'),
			integrity: `sha512-${createHash('sha512').update(harper).digest('base64')}`,
		});
		assert.strictEqual(manifest.files[`harperfast-harper-pro-${version}.tgz`].name, '@harperfast/harper-pro');
		assert.strictEqual(
			manifest.files[`harperfast-harper-linux-arm64-musl-${version}.tgz`].name,
			'@harperfast/harper-linux-arm64-musl'
		);
		assert.strictEqual(run(['check-manifest', out, version, commit, 'true']).status, 0);

		const otherCommit = run(['check-manifest', out, version, 'b'.repeat(40), 'true']);
		assert.strictEqual(otherCommit.status, 1);
		assert.match(otherCommit.stderr, /were built from a{40}, not b{40}/);
		writeFileSync(join(out, `harperfast-harper-${version}.tgz`), 'replaced');
		const replaced = run(['check-manifest', out, version, commit, 'true']);
		assert.strictEqual(replaced.status, 1);
		assert.match(replaced.stderr, /harperfast-harper-1\.2\.0\.tgz does not match the manifest/);
	});

	describe('download', function () {
		// gh copies the assets named by --pattern from the release directory, all but WITHHELD on the first
		// WITHHOLD_ATTEMPTS attempts. sleep returns at once.
		beforeEach(() => {
			const bin = join(dir, 'bin');
			mkdirSync(bin);
			writeFileSync(
				join(bin, 'gh'),
				`#!/bin/bash
attempts=$(( $(cat "${join(dir, 'attempts')}" 2> /dev/null || echo 0) + 1 ))
echo "$attempts" > "${join(dir, 'attempts')}"
echo "$*" >> "${join(dir, 'gh.log')}"
while [ $# -gt 0 ]; do
	case "$1" in
		--dir) out=$2; shift ;;
		--pattern)
			if [ "$2" != "$WITHHELD" ] || [ "$attempts" -gt "$WITHHOLD_ATTEMPTS" ]; then
				cp "${join(dir, 'release')}/$2" "$out/"
			fi
			shift ;;
	esac
	shift
done
`
			);
			writeFileSync(join(bin, 'sleep'), '#!/bin/sh\n');
			for (const tool of ['gh', 'sleep']) chmodSync(join(bin, tool), 0o755);
			mkdirSync(join(dir, 'release'));
			for (const asset of [
				...platformArchives,
				`harper-${version}.tgz`,
				`harperfast-harper-${version}.tgz`,
				`harperfast-harper-pro-${version}.tgz`,
				'release-manifest.json',
				// Attached by hand after the draft: never downloaded, so never mistaken for a release archive.
				'extra-1.2.0.tgz',
			]) {
				writeFileSync(join(dir, 'release', asset), asset);
			}
		});
		const download = (hasPro, withhold) =>
			run(['download', `v${version}`, join(dir, 'out'), version, hasPro], {
				PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`,
				WITHHELD: `harperfast-harper-${version}.tgz`,
				WITHHOLD_ATTEMPTS: `${withhold}`,
			});

		it('gets exactly the release’s expected assets, retrying until every one is there', () => {
			const result = download('true', 2);
			assert.strictEqual(result.status, 0, result.stderr);
			assert.strictEqual(readFileSync(join(dir, 'attempts'), 'utf8').trim(), '3');
			assert.match(result.stdout, /missing harperfast-harper-1\.2\.0\.tgz/);
			assert.deepStrictEqual(
				readdirSync(join(dir, 'out')).sort(),
				[
					...platformArchives,
					'harper-1.2.0.tgz',
					'harperfast-harper-1.2.0.tgz',
					'harperfast-harper-pro-1.2.0.tgz',
					'release-manifest.json',
				].sort()
			);
		});

		it('leaves Pro out of a core-only release, and fails when an asset never arrives', () => {
			const core = download('false', 0);
			assert.strictEqual(core.status, 0, core.stderr);
			assert.ok(!existsSync(join(dir, 'out', `harperfast-harper-pro-${version}.tgz`)));
			rmSync(join(dir, 'out'), { recursive: true });
			rmSync(join(dir, 'attempts'));
			const missing = download('true', 99);
			assert.strictEqual(missing.status, 1);
			assert.match(
				missing.stderr,
				/could not download the assets of release v1\.2\.0; missing harperfast-harper-1\.2\.0\.tgz/
			);
			assert.strictEqual(readFileSync(join(dir, 'attempts'), 'utf8').trim(), '5');
		});
	});
});
