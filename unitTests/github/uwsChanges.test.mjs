import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

const SCRIPT = resolve(import.meta.dirname, '../../.github/scripts/uws-changes.sh');

describe('uws-changes.sh', function () {
	let dir;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'uws-changes-'));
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
		git('config', 'user.name', 'uws fixture');
		git('config', 'user.email', 'uws@example.invalid');
		git('config', 'commit.gpgSign', 'false');
		write({ 'server/http.ts': 'base\n' });
		if (native) write({ 'native/uws/package.json': '{"version":"0.1.0"}\n', 'native/uws/src/index.ts': 'base\n' });
		write(base);
		git('add', '.');
		git('commit', '-qm', 'base');
		write(change);
		git('add', '.');
		git('commit', '-qm', 'change');
	}
	// `published` at a commit: npm prints the version and that gitHead; `platform-only`: the same, but the
	// facade lacks the version; `mixed`: published, but the facade names `facadeGitHead`; `unpublished`: the
	// package lacks the version; `absent`: E404, no such package; `broken`: another registry error.
	function registry(state, gitHead = '', facadeGitHead = gitHead) {
		const bin = join(dir, 'bin');
		mkdirSync(bin, { recursive: true });
		const npm = join(bin, 'npm');
		writeFileSync(
			npm,
			`#!/bin/sh
case "${state} $*" in
	platform-only*@harperfast/uws@*) ;;
	platform-only*gitHead) echo '${gitHead}' ;;
	mixed*@harperfast/uws@*gitHead) echo '${facadeGitHead}' ;;
	mixed*gitHead) echo '${gitHead}' ;;
	mixed*) echo '"0.1.0"' ;;
	platform-only*) echo '"0.1.0"' ;;
	published*gitHead) echo '${gitHead}' ;;
	published*) echo '"0.1.0"' ;;
	unpublished*) ;;
	absent*) echo '{"error":{"code":"E404"}}'; exit 1 ;;
	*) echo '{"error":{"code":"E500"}}'; exit 1 ;;
esac
`
		);
		chmodSync(npm, 0o755);
	}
	function run(event, state = 'published', gitHead = git('rev-parse', 'HEAD^1').trim(), facadeGitHead = gitHead) {
		registry(state, gitHead, facadeGitHead);
		const output = join(dir, 'output');
		writeFileSync(output, '');
		const result = spawnSync('bash', [SCRIPT, event], {
			cwd: repo(),
			env: { ...process.env, PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, GITHUB_OUTPUT: output },
			encoding: 'utf8',
			timeout: 30_000,
		});
		return { ...result, build: /build=(\w+)/.exec(result.stdout)?.[1] };
	}

	it('skips the build on a tree without the binding', () => {
		pullRequest({ 'server/http.ts': 'changed\n' }, { native: false });
		const result = run('pull_request');
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.build, 'false');
	});

	it('skips the build when a pull request leaves the binding alone', () => {
		pullRequest({ 'server/http.ts': 'changed\n' });
		const result = run('pull_request');
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.build, 'false');
	});

	const lockfile = (packages) =>
		JSON.stringify({
			packages: Object.fromEntries(
				Object.entries(packages).map(([name, version]) => [`node_modules/${name}`, { version }])
			),
		});

	it('builds when the root lockfile moves the toolchain the binding builds with', () => {
		const base = {
			'package-lock.json': lockfile({ 'node-gyp': '13.1.0', 'typescript': '5.8.2', 'lodash': '4.17.21' }),
		};
		pullRequest(
			{ 'package-lock.json': lockfile({ 'node-gyp': '13.1.0', 'typescript': '5.9.3', 'lodash': '4.17.21' }) },
			{ base }
		);
		const result = run('pull_request');
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.build, 'true');
	});

	it('skips the build when the root lockfile leaves that toolchain alone', () => {
		const base = {
			'package-lock.json': lockfile({ 'node-gyp': '13.1.0', 'typescript': '5.8.2', 'lodash': '4.17.21' }),
		};
		pullRequest(
			{ 'package-lock.json': lockfile({ 'node-gyp': '13.1.0', 'typescript': '5.8.2', 'lodash': '4.17.23' }) },
			{ base }
		);
		const result = run('pull_request');
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.build, 'false');
	});

	it('builds a test-only change without asking for a new version', () => {
		pullRequest({ 'native/uws/test/app.test.mts': 'new\n' });
		const result = run('pull_request', 'published');
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.build, 'true');
	});

	it('builds a change to the build workflow without asking for a new version', () => {
		pullRequest({ '.github/workflows/uws-build.yml': 'changed\n' });
		const result = run('pull_request', 'published');
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.build, 'true');
	});

	it('refuses a change to what ships under a version built from another commit', () => {
		pullRequest({ 'native/uws/src/index.ts': 'changed\n' });
		const result = run('pull_request', 'published');
		assert.strictEqual(result.status, 1);
		assert.match(
			result.stderr,
			/@harperfast\/uws@0\.1\.0 is published, built from [0-9a-f]{40}.*native\/uws\/src\/index\.ts/
		);
	});

	it('refuses that change when a publish left only platform packages at the version', () => {
		pullRequest({ 'native/uws/src/index.ts': 'changed\n' });
		const result = run('pull_request', 'platform-only');
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /@harperfast\/uws-darwin-arm64@0\.1\.0 is published, built from/);
	});

	it('names every package publishing writes', async () => {
		const { TARGETS } = await import('../../native/uws/scripts/targets.mts');
		const listed = /^packages=\(([^)]*)\)/m.exec(readFileSync(SCRIPT, 'utf8'))[1].split(/\s+/).filter(Boolean);
		assert.deepStrictEqual(listed, ['uws', ...TARGETS.map((target) => `uws-${target}`)]);
	});

	it('accepts the change a published version was built from', () => {
		pullRequest({ 'native/uws/src/index.ts': 'changed\n' });
		const result = run('pull_request', 'published', git('rev-parse', 'HEAD').trim());
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.build, 'true');
	});

	it('refuses a version whose packages name different commits, even with the same files', () => {
		pullRequest({ 'native/uws/src/index.ts': 'changed\n' });
		const head = git('rev-parse', 'HEAD').trim();
		const twin = git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'twin').trim();
		const result = run('pull_request', 'mixed', twin, head);
		assert.strictEqual(result.status, 1, result.stdout + result.stderr);
		assert.match(result.stdout + result.stderr, /built from .* and from /);
	});

	it('refuses a published version that names no commit', () => {
		pullRequest({ 'native/uws/src/index.ts': 'changed\n' });
		const result = run('pull_request', 'published', '');
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /@harperfast\/uws@0\.1\.0 names no commit it was built from/);
	});

	it('accepts a change to what ships under a version npm does not have', () => {
		pullRequest({ 'native/uws/src/index.ts': 'changed\n' });
		for (const state of ['unpublished', 'absent']) {
			const result = run('pull_request', state);
			assert.strictEqual(result.status, 0, `${state}: ${result.stderr}`);
			assert.strictEqual(result.build, 'true', state);
		}
	});

	it('fails when the registry cannot be read', () => {
		pullRequest({ 'native/uws/src/index.ts': 'changed\n' });
		const result = run('pull_request', 'broken');
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /could not read @harperfast\/uws@0\.1\.0/);
	});

	it('builds on a schedule or dispatch whatever changed', () => {
		pullRequest({ 'server/http.ts': 'changed\n' });
		for (const event of ['schedule', 'workflow_dispatch']) {
			assert.strictEqual(run(event).build, 'true', event);
		}
	});
});
