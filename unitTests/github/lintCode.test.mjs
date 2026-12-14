import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { parse } from 'yaml';

const ROOT = resolve(import.meta.dirname, '../..');
const workflow = parse(readFileSync(join(ROOT, '.github/workflows/lint-code.yaml'), 'utf8'));
const step = workflow.jobs.runLinter.steps.find((candidate) => candidate.name === 'Check design docs');
const BEFORE = '0123456789abcdef0123456789abcdef01234567';
const HEAD = 'fedcba9876543210fedcba9876543210fedcba98';

describe('lint-code.yaml design-docs step', function () {
	let dir;
	beforeEach(function () {
		dir = mkdtempSync(join(tmpdir(), 'lint-code-'));
		for (const command of ['npm', 'git']) {
			const stub = join(dir, command);
			writeFileSync(stub, `#!/bin/sh\necho "${command} $*" >> "${join(dir, 'calls')}"\n`);
			chmodSync(stub, 0o755);
		}
	});
	afterEach(function () {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	// Runs the step the way GitHub runs a `run:` with no `shell:` on Linux: `bash -e {0}`.
	const callsFor = (env) => {
		const script = join(dir, 'step.sh');
		writeFileSync(script, step.run);
		const result = spawnSync('bash', ['--noprofile', '--norc', '-e', script], {
			cwd: dir,
			env: { PATH: `${dir}${delimiter}${process.env.PATH}`, ...env },
			encoding: 'utf8',
			timeout: 60_000,
		});
		assert.strictEqual(result.status, 0, result.stderr);
		return readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
	};

	it("judges a pull request's head merged onto its base branch's current tip", function () {
		assert.deepStrictEqual(callsFor({ EVENT: 'pull_request', BEFORE: '', BASE_REF: 'v5.4', HEAD_SHA: HEAD }), [
			'git rev-parse HEAD:package-lock.json',
			'git fetch --no-tags --filter=blob:none --depth=2147483647 origin +refs/heads/v5.4:refs/remotes/origin/v5.4',
			'git checkout --quiet --force --detach origin/v5.4',
			`git -c user.name=design-docs -c user.email=design-docs@invalid merge --no-commit --no-ff ${HEAD}`,
			'git hash-object package-lock.json',
			'git rev-parse --short origin/v5.4',
			'npm run check:design-docs -- --base origin/v5.4',
		]);
	});

	it('compares a push with the tip it replaced and skips the floor rule', function () {
		assert.deepStrictEqual(callsFor({ EVENT: 'push', BEFORE }), [
			`git fetch --no-tags --depth=1 origin ${BEFORE}`,
			`npm run check:design-docs -- --base ${BEFORE} --push`,
		]);
	});

	it('checks the tree alone for a new branch and a scheduled run', function () {
		assert.deepStrictEqual(callsFor({ EVENT: 'push', BEFORE: '0'.repeat(40) }), ['npm run check:design-docs --']);
		rmSync(join(dir, 'calls'));
		assert.deepStrictEqual(callsFor({ EVENT: 'schedule', BEFORE: '' }), ['npm run check:design-docs --']);
	});
});

describe('lint-code.yaml design-docs step on a pull request', function () {
	const CHECKER = join(ROOT, 'build-tools/check-design-docs.mjs');
	const BUDGET = 40 * 1024;
	let dir;
	afterEach(function () {
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	const words = (seed, bytes) => {
		let text = '';
		for (let i = 0; text.length < bytes; i++) text += ` ${seed}${i}`;
		return `${text.slice(1, bytes)}\n`;
	};
	// A note of `size` bytes whose head and tail paragraphs are far enough apart for two edits to merge cleanly.
	const note = (size, { head = '', tail = '' } = {}) => {
		const build = (pad) => `## Note\n\n${head}\n\n${words('pad', pad)}\n${tail}\n`;
		let pad = size - Buffer.byteLength(build(2));
		pad += size - Buffer.byteLength(build(pad));
		return build(pad);
	};

	// `advance`: false leaves the base branch where GitHub built the merge ref; 'clean' adds a note edit that merges
	// with the pull request's; 'conflict' edits the lines the pull request edited. `lock` changes package-lock.json there.
	const fixture = ({ advance, lock = false }) => {
		dir = mkdtempSync(join(tmpdir(), 'lint-code-pr-'));
		const config = join(dir, 'gitconfig');
		writeFileSync(config, '[user]\n\tname = Test\n\temail = test@example.com\n[commit]\n\tgpgsign = false\n');
		const env = {
			...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
			GIT_CONFIG_GLOBAL: config,
			GIT_CONFIG_NOSYSTEM: '1',
		};
		const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', timeout: 60_000 }).trim();
		const origin = join(dir, 'origin.git');
		git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
		git(origin, 'config', 'uploadpack.allowFilter', 'true');
		git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
		const url = `file://${origin}`;
		const work = join(dir, 'work');
		mkdirSync(join(work, 'lib'), { recursive: true });
		git(work, 'init', '-q', '-b', 'main');
		git(work, 'remote', 'add', 'origin', url);
		const write = (files) => {
			for (const [file, text] of Object.entries(files)) writeFileSync(join(work, file), text);
		};
		const commit = (message) => {
			git(work, 'add', '-A');
			git(work, 'commit', '-q', '-m', message);
			return git(work, 'rev-parse', 'HEAD');
		};
		write({ 'seed.txt': 'a parent for the commit the pull request forks from\n' });
		commit('seed');
		const base = BUDGET - 400;
		write({
			'DESIGN.md': '- [Note](lib/DESIGN.md#note) — one line.\n',
			'lib/DESIGN.md': note(base),
			'package-lock.json': 'lock 1\n',
		});
		commit('base');
		git(work, 'push', '-q', 'origin', 'main');

		// Main moves once before GitHub builds the merge ref and once after, so the checkout lacks the merge base.
		git(work, 'checkout', '-q', '-b', 'b');
		write({ 'lib/other.txt': 'first commit of the pull request\n' });
		commit('b1');
		write({ 'lib/DESIGN.md': note(base + 300, { tail: words('b', 300) }) });
		const head = commit('b2');
		git(work, 'checkout', '-q', 'main');
		write({ 'unrelated.txt': 'main moves before the merge ref is built\n' });
		commit('main 1');
		git(work, 'push', '-q', 'origin', 'main');
		git(work, 'checkout', '-q', '--detach', 'main');
		git(work, 'merge', '-q', '--no-ff', '-m', 'merge b', 'b');
		git(work, 'push', '-q', 'origin', 'HEAD:refs/pull/1/merge');

		git(work, 'checkout', '-q', 'main');
		if (advance) {
			write({
				'lib/DESIGN.md': note(
					base + 300,
					advance === 'conflict' ? { tail: words('a', 300) } : { head: words('a', 300) }
				),
			});
			commit('a');
			git(work, 'push', '-q', 'origin', 'main');
		}
		if (lock) {
			write({ 'package-lock.json': 'lock 2\n' });
			commit('lock');
			git(work, 'push', '-q', 'origin', 'main');
		}

		// What actions/checkout leaves for a pull_request event: the merge commit and its two parents, nothing else.
		const ci = join(dir, 'ci');
		mkdirSync(ci);
		git(ci, 'init', '-q', '-b', 'main');
		git(ci, 'remote', 'add', 'origin', url);
		git(ci, 'fetch', '-q', '--no-tags', '--depth=2', 'origin', 'refs/pull/1/merge');
		git(ci, 'checkout', '-q', '--detach', 'FETCH_HEAD');
		const bin = join(dir, 'bin');
		mkdirSync(bin);
		const npm = join(bin, 'npm');
		const installs = join(dir, 'installs');
		writeFileSync(
			npm,
			`#!/bin/sh\nif [ "$1" = ci ]; then echo ci >> "${installs}"; exit 0; fi\nshift 3\nexec "${process.execPath}" "${CHECKER}" --root "$PWD" "$@"\n`
		);
		chmodSync(npm, 0o755);
		const script = join(dir, 'step.sh');
		writeFileSync(script, step.run);
		// A runner has no git identity, and git asks for one even for a merge that stops before committing.
		const noIdentity = join(dir, 'gitconfig-no-identity');
		writeFileSync(noIdentity, '[user]\n\tuseConfigOnly = true\n[commit]\n\tgpgsign = false\n');
		const run = () =>
			spawnSync('bash', ['--noprofile', '--norc', '-e', script], {
				cwd: ci,
				env: {
					...env,
					GIT_CONFIG_GLOBAL: noIdentity,
					PATH: `${bin}${delimiter}${process.env.PATH}`,
					EVENT: 'pull_request',
					BEFORE: '',
					BASE_REF: 'main',
					HEAD_SHA: head,
				},
				encoding: 'utf8',
				timeout: 120_000,
			});
		const installed = () => existsSync(installs);
		return { run, git, ci, head, installed };
	};

	it('fails a pull request whose stale merge commit passes once the base branch has moved', function () {
		const { run, git, ci, head } = fixture({ advance: 'clean' });
		const stale = spawnSync(process.execPath, [CHECKER, '--root', ci, '--base', 'HEAD^1'], {
			encoding: 'utf8',
			timeout: 60_000,
		});
		assert.strictEqual(stale.status, 0, `the check this step replaced passes the stale merge commit: ${stale.stderr}`);
		const result = run();
		assert.strictEqual(result.status, 1, result.stderr);
		assert.match(result.stdout, new RegExp(`design docs: ${head.slice(0, 10)} merged onto origin/main`));
		assert.match(result.stderr, /lib\/DESIGN\.md is [\d,]+ bytes, over its budget/);
		assert.strictEqual(
			git(ci, 'rev-parse', 'HEAD'),
			git(ci, 'rev-parse', 'origin/main'),
			'the merge is never committed'
		);
	});

	it('fails a pull request that no longer merges onto the base branch, naming the file', function () {
		const result = fixture({ advance: 'conflict' }).run();
		assert.strictEqual(result.status, 1, result.stderr);
		assert.match(result.stdout, /CONFLICT \(content\): Merge conflict in lib\/DESIGN\.md/);
		assert.match(result.stderr, /does not merge onto the current tip of main; rebase it/);
		assert.doesNotMatch(result.stdout, /merged onto/);
	});

	it('passes the same pull request while the base branch has not moved', function () {
		const { run, installed } = fixture({ advance: false });
		const result = run();
		assert.strictEqual(result.status, 0, result.stderr);
		assert.match(result.stdout, /merged onto origin\/main/);
		assert.strictEqual(installed(), false, 'dependencies stay as installed when the lockfile did not change');
	});

	it('installs again when the merge changes the lockfile, so the checker and its dependencies match', function () {
		const { run, installed } = fixture({ advance: false, lock: true });
		const result = run();
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(installed(), true);
	});
});
