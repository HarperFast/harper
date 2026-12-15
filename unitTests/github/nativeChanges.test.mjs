import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const SCRIPT = resolve(import.meta.dirname, '../../.github/scripts/native-changes.sh');

describe('native-changes.sh', function () {
	let dir;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'native-changes-'));
	});
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	});

	const repo = () => join(dir, 'repo');
	const git = (...args) => execFileSync('git', args, { cwd: repo(), encoding: 'utf8' });
	function write(files) {
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(repo(), path)), { recursive: true });
			writeFileSync(join(repo(), path), text);
		}
	}
	// A base commit, then a commit with `change` on top: a pull request's merge commit and its first parent.
	function pullRequest(change, { native = true, base = {} } = {}) {
		mkdirSync(repo());
		git('init', '-q');
		git('config', 'user.name', 'native fixture');
		git('config', 'user.email', 'native@example.invalid');
		git('config', 'commit.gpgSign', 'false');
		write({ 'server/http.ts': 'base\n', 'utility/packageUtils.js': 'base\n' });
		if (native) write({ 'native/binding.gyp': '{}\n', 'native/lib/uws.ts': 'base\n' });
		write(base);
		git('add', '.');
		git('commit', '-qm', 'base');
		write(change);
		git('add', '.');
		git('commit', '-qm', 'change');
	}
	function run(event) {
		const output = join(dir, 'output');
		writeFileSync(output, '');
		const result = spawnSync('bash', [SCRIPT, event], {
			cwd: repo(),
			env: { ...process.env, GITHUB_OUTPUT: output },
			encoding: 'utf8',
			timeout: 30_000,
		});
		return { ...result, build: /build=(\w+)/.exec(result.stdout)?.[1] };
	}
	const lockfile = (packages) =>
		JSON.stringify({
			packages: Object.fromEntries(
				Object.entries(packages).map(([name, version]) => [`node_modules/${name}`, { version }])
			),
		});

	it('skips the build on a tree without native code', () => {
		pullRequest({ 'server/http.ts': 'changed\n' }, { native: false });
		const result = run('pull_request');
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.build, 'false');
	});

	it('skips the build when a pull request leaves the addon, its loader and its toolchain alone', () => {
		pullRequest(
			{
				'server/http.ts': 'changed\n',
				'package-lock.json': lockfile({ 'node-gyp': '13.1.0', 'typescript': '5.8.2', 'lodash': '4.17.22' }),
			},
			{ base: { 'package-lock.json': lockfile({ 'node-gyp': '13.1.0', 'typescript': '5.8.2', 'lodash': '4.17.21' }) } }
		);
		const result = run('pull_request');
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.build, 'false');
	});

	for (const [what, change] of [
		['native/', { 'native/lib/uws.ts': 'changed\n' }],
		['its tests', { 'native/test/new.test.mts': 'new\n' }],
		["the loader's package root lookup", { 'utility/packageUtils.js': 'changed\n' }],
		['the build workflow', { '.github/workflows/native-build.yml': 'changed\n' }],
	]) {
		it(`builds when a pull request changes ${what}`, () => {
			pullRequest(change);
			const result = run('pull_request');
			assert.strictEqual(result.status, 0, result.stderr);
			assert.strictEqual(result.build, 'true');
		});
	}

	it('builds when the root lockfile moves the toolchain the addon builds with', () => {
		pullRequest(
			{ 'package-lock.json': lockfile({ 'node-gyp': '13.1.0', 'typescript': '5.9.3' }) },
			{ base: { 'package-lock.json': lockfile({ 'node-gyp': '13.1.0', 'typescript': '5.8.2' }) } }
		);
		const result = run('pull_request');
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.build, 'true');
	});

	it("builds when package.json changes the addon's scripts, and not for another change to it", () => {
		const manifest = (scripts) => JSON.stringify({ scripts: { 'build:native': 'node-gyp rebuild', ...scripts } });
		pullRequest(
			{ 'package.json': manifest({ 'build:native': 'node-gyp rebuild --directory native' }) },
			{ base: { 'package.json': manifest() } }
		);
		assert.strictEqual(run('pull_request').build, 'true');
		rmSync(repo(), { recursive: true, force: true });
		pullRequest({ 'package.json': manifest({ lint: 'oxlint' }) }, { base: { 'package.json': manifest() } });
		assert.strictEqual(run('pull_request').build, 'false');
	});

	it('builds on a schedule or dispatch whatever changed', () => {
		pullRequest({ 'server/http.ts': 'changed\n' });
		for (const event of ['schedule', 'workflow_dispatch']) {
			assert.strictEqual(run(event).build, 'true', event);
		}
	});
});
