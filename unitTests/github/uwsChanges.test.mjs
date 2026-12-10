import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

const SCRIPT = resolve(import.meta.dirname, '../../.github/scripts/uws-changes.sh');

describe('uws-changes.sh', function () {
	let dir;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'uws-changes-'));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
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
	function pullRequest(change, { native = true } = {}) {
		mkdirSync(repo());
		git('init', '-q');
		git('config', 'user.name', 'uws fixture');
		git('config', 'user.email', 'uws@example.invalid');
		git('config', 'commit.gpgSign', 'false');
		write({ 'server/http.ts': 'base\n' });
		if (native) write({ 'native/uws/package.json': '{"version":"0.1.0"}\n', 'native/uws/src/index.ts': 'base\n' });
		git('add', '.');
		git('commit', '-qm', 'base');
		write(change);
		git('add', '.');
		git('commit', '-qm', 'change');
	}
	// `published`: npm prints the version; `absent`: E404; `broken`: another registry error.
	function registry(state) {
		const bin = join(dir, 'bin');
		mkdirSync(bin, { recursive: true });
		const npm = join(bin, 'npm');
		writeFileSync(
			npm,
			`#!/bin/sh
case ${state} in
	published) echo '"0.1.0"' ;;
	absent) echo '{"error":{"code":"E404"}}'; exit 1 ;;
	*) echo '{"error":{"code":"E500"}}'; exit 1 ;;
esac
`
		);
		chmodSync(npm, 0o755);
	}
	function run(event, state = 'published') {
		registry(state);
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

	it('builds a test-only change without asking for a new version', () => {
		pullRequest({ 'native/uws/test/app.test.mts': 'new\n' });
		const result = run('pull_request', 'published');
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.build, 'true');
	});

	it('refuses a change to what ships while the version is published', () => {
		pullRequest({ 'native/uws/src/index.ts': 'changed\n' });
		const result = run('pull_request', 'published');
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /@harperfast\/uws@0\.1\.0 is already published.*native\/uws\/src\/index\.ts/);
	});

	it('accepts that change once the version is not on the registry', () => {
		pullRequest({ 'native/uws/src/index.ts': 'changed\n' });
		const result = run('pull_request', 'absent');
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.build, 'true');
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
