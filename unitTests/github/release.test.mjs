import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
	chmodSync,
	cpSync,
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
import { parse } from 'yaml';

const ROOT = resolve(import.meta.dirname, '../..');
const scripts = join(ROOT, '.github/scripts');
const semver = join(ROOT, 'node_modules/.bin/semver');
const release = parse(readFileSync(join(ROOT, '.github/workflows/release.yaml'), 'utf8'));
// actions/download-artifact's `pattern` is a glob over artifact names; these use only `*`.
const globMatches = (name, pattern) =>
	new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`).test(name);

let dir;

function stub(name, body) {
	const bin = join(dir, 'bin');
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, name), body);
	chmodSync(join(bin, name), 0o755);
}

// Runs a script the way a workflow `run:` step does, with the stubs ahead of the real tools on PATH.
function run(script, args, { cwd = dir, env = {} } = {}) {
	const output = join(dir, `output-${Math.random().toString(36).slice(2)}`);
	writeFileSync(output, '');
	const result = spawnSync('bash', [join(scripts, script), ...args], {
		cwd,
		env: { ...process.env, PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`, GITHUB_OUTPUT: output, ...env },
		encoding: 'utf8',
		timeout: 60_000,
	});
	const outputs = Object.fromEntries(
		readFileSync(output, 'utf8')
			.split('\n')
			.filter(Boolean)
			.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
	);
	return { ...result, outputs };
}

describe('release flow', function () {
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), 'release-flow-'));
	});
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	});

	describe('release-plan.sh', function () {
		let repo;
		function git(...args) {
			return execFileSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 10_000 }).trim();
		}

		// A checkout at `version`, with pro/ unless coreOnly.
		function checkout({ coreOnly = false, proVersion, version = '1.2.0' } = {}) {
			repo = join(dir, 'repo');
			mkdirSync(repo);
			git('init', '-q');
			git('config', 'user.name', 'Release fixture');
			git('config', 'user.email', 'release@example.invalid');
			git('config', 'commit.gpgSign', 'false');
			git('config', 'tag.gpgSign', 'false');
			writeFileSync(
				join(repo, 'package.json'),
				JSON.stringify({
					name: 'harper',
					version,
					bin: { harper: './dist/bin/harper.js' },
					files: ['dist'],
				})
			);
			if (!coreOnly) {
				mkdirSync(join(repo, 'pro/build-tools'), { recursive: true });
				cpSync(join(ROOT, 'pro/build-tools/proPackage.mts'), join(repo, 'pro/build-tools/proPackage.mts'));
				writeFileSync(
					join(repo, 'pro/package.pro.json'),
					JSON.stringify({
						name: '@harperfast/harper-pro',
						...(proVersion ? { version: proVersion } : {}),
						main: 'dist/bin/harper.js',
						bin: { harper: 'dist/bin/harper.js', harperdb: 'dist/bin/harper.js' },
					})
				);
			}
			git('add', '.');
			git('commit', '-qm', `Release v${version}`);
			return git('rev-parse', 'HEAD');
		}

		// gh release view answers from GH_RELEASE: none, draft or published.
		beforeEach(() => {
			stub(
				'gh',
				`#!/bin/sh
case "$GH_RELEASE" in
	draft) echo true ;;
	published) echo false ;;
	*) echo 'release not found' >&2; exit 1 ;;
esac
`
			);
		});

		const plan = (env) =>
			run('release-plan.sh', [], { cwd: repo, env: { GITHUB_REPOSITORY: 'HarperFast/harper', ...env } });

		it('makes every pull_request run a dry run of both stages, versioned from package.json', () => {
			const sha = checkout();
			const result = plan({ EVENT: 'pull_request', REF: 'refs/pull/1/merge', SHA: sha });
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(result.outputs, {
				'dry-run': 'true',
				'prepare': 'true',
				'publish': 'true',
				'tag': 'v1.2.0',
				'version': '1.2.0',
				'prerelease': 'false',
				'has-pro': 'true',
				'commit': sha,
			});
		});

		it('prepares on a tag push and publishes on the release event, harper alone on a core-only tree', () => {
			const sha = checkout({ coreOnly: true });
			git('tag', '-a', 'v1.2.0', '-m', 'v1.2.0');
			const prepare = plan({ EVENT: 'push', REF: 'refs/tags/v1.2.0', SHA: sha });
			assert.strictEqual(prepare.status, 0, prepare.stderr);
			assert.strictEqual(prepare.outputs['dry-run'], 'false');
			assert.strictEqual(prepare.outputs.prepare, 'true');
			assert.strictEqual(prepare.outputs.publish, 'false');
			assert.strictEqual(prepare.outputs['has-pro'], 'false');
			const publish = plan({ EVENT: 'release', REF: 'refs/tags/v1.2.0', SHA: sha, GH_RELEASE: 'published' });
			assert.strictEqual(publish.status, 0, publish.stderr);
			assert.strictEqual(publish.outputs.prepare, 'false');
			assert.strictEqual(publish.outputs.publish, 'true');
		});

		it('never re-drafts a published release, and publishes only a published one', () => {
			const sha = checkout();
			git('tag', '-a', 'v1.2.0', '-m', 'v1.2.0');
			const tagged = plan({ EVENT: 'push', REF: 'refs/tags/v1.2.0', SHA: sha, GH_RELEASE: 'published' });
			assert.strictEqual(tagged.status, 0, tagged.stderr);
			assert.strictEqual(tagged.outputs.prepare, 'false');
			assert.strictEqual(tagged.outputs.publish, 'false');
			const draft = plan({
				EVENT: 'workflow_dispatch',
				REF: 'refs/tags/v1.2.0',
				SHA: sha,
				DRY_RUN: 'false',
				STAGE: 'publish',
				GH_RELEASE: 'draft',
			});
			assert.strictEqual(draft.status, 1);
			assert.match(draft.stderr, /no published GitHub release/);
		});

		it('runs a live release only from its tag, so publishing a draft can never mint an unsigned one', () => {
			const sha = checkout();
			const result = plan({
				EVENT: 'workflow_dispatch',
				REF: 'refs/heads/main',
				SHA: sha,
				DRY_RUN: 'false',
				STAGE: 'prepare',
			});
			assert.strictEqual(result.status, 1);
			assert.match(result.stderr, /runs from its release tag/);
			const dryRun = plan({
				EVENT: 'workflow_dispatch',
				REF: 'refs/heads/main',
				SHA: sha,
				DRY_RUN: 'true',
				STAGE: 'prepare',
			});
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			assert.strictEqual(dryRun.outputs.publish, 'true');
		});

		it('refuses a tag that is not the package version, a malformed tag, or a Pro version that differs', () => {
			let sha = checkout();
			git('tag', '-a', 'v1.2.1', '-m', 'v1.2.1');
			const other = plan({ EVENT: 'push', REF: 'refs/tags/v1.2.1', SHA: sha });
			assert.strictEqual(other.status, 1);
			assert.match(other.stderr, /package\.json is at 1\.2\.0, but the release is 1\.2\.1/);
			const malformed = plan({ EVENT: 'push', REF: 'refs/tags/v1.2', SHA: sha });
			assert.strictEqual(malformed.status, 1);
			assert.match(malformed.stderr, /not a release tag/);
			rmSync(repo, { recursive: true, force: true });
			sha = checkout({ proVersion: '1.1.0' });
			const pro = plan({ EVENT: 'pull_request', REF: 'refs/pull/1/merge', SHA: sha });
			assert.strictEqual(pro.status, 1);
			assert.match(pro.stderr, /must match package\.json/);
		});

		it('takes only alpha, beta and rc prereleases, whose versions cannot name a stable image variant', () => {
			let sha = checkout({ version: '1.2.0-rc.1' });
			git('tag', '-a', 'v1.2.0-rc.1', '-m', 'v1.2.0-rc.1');
			const rc = plan({ EVENT: 'push', REF: 'refs/tags/v1.2.0-rc.1', SHA: sha });
			assert.strictEqual(rc.status, 0, rc.stderr);
			assert.strictEqual(rc.outputs.prerelease, 'true');
			assert.strictEqual(rc.outputs.version, '1.2.0-rc.1');
			rmSync(repo, { recursive: true, force: true });
			// 1.2.0-node26 is also the exact image tag of the stable 1.2.0's Node 26 variant.
			sha = checkout({ version: '1.2.0-node26' });
			git('tag', '-a', 'v1.2.0-node26', '-m', 'v1.2.0-node26');
			for (const event of [
				{ EVENT: 'push', REF: 'refs/tags/v1.2.0-node26' },
				{ EVENT: 'pull_request', REF: 'refs/pull/1/merge' },
			]) {
				const variant = plan({ ...event, SHA: sha });
				assert.strictEqual(variant.status, 1, event.EVENT);
				assert.match(variant.stderr, /v1\.2\.0-node26 is not a release tag/);
			}
		});

		it('refuses a tag that names another commit, and only warns about it in a dry run', () => {
			const tagged = checkout();
			git('tag', '-a', 'v1.2.0', '-m', 'v1.2.0');
			git('commit', '-q', '--allow-empty', '-m', 'Later');
			const head = git('rev-parse', 'HEAD');
			const live = plan({
				EVENT: 'workflow_dispatch',
				REF: 'refs/tags/v1.2.0',
				SHA: head,
				DRY_RUN: 'false',
				STAGE: 'prepare',
			});
			assert.strictEqual(live.status, 1);
			assert.match(live.stderr, new RegExp(`v1\\.2\\.0 names ${tagged}`));
			const dryRun = plan({ EVENT: 'pull_request', REF: 'refs/pull/1/merge', SHA: head });
			assert.strictEqual(dryRun.status, 0, dryRun.stderr);
			assert.match(dryRun.stderr + dryRun.stdout, /::warning::v1\.2\.0 names/);
		});
	});

	describe('release-npm.sh', function () {
		let state;

		// A registry in a JSON file: { name: { versions: { version: integrity }, tags: { tag: version } } }, plus
		// `fail` naming a command that errors and `publishFails` ('before' or 'after' the version is committed).
		// A registry that serves writes late: after each write, `lag` views still read `served`, the packages as
		// they were before it; `served` with `staleReads` starts in that state. The next `failViews` views fail
		// (`failViewsAfterWrite: [passing, failing]` after the first write), views after a write take
		// `slowViewsAfterWrite` seconds, and `refuse` ({ command, code }) refuses a dist-tag command. `npm12`
		// prints an object result inside a one-element array, as npm 12.2 does; an array result stays as it is. `dirtyViews`
		// follows the dist-tags output with text that is not JSON.
		function registry(packages, extra = {}) {
			state = join(dir, 'registry.json');
			writeFileSync(state, JSON.stringify({ packages, ...extra }));
			stub(
				'npm',
				`#!/usr/bin/env node
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const file = ${JSON.stringify(state)};
const registry = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(file + '.log', args.join(' ') + '\\n');
const save = () => fs.writeFileSync(file, JSON.stringify(registry));
const lookup = (packages, name) =>
	packages[name] ??
	process.exit((console.log(JSON.stringify({ error: { code: 'E404' } })), console.error('npm error code E404'), 1));
const pkg = (name) => lookup(registry.packages, name);
const write = () => {
	if (registry.lag) {
		registry.served = JSON.parse(JSON.stringify(registry.packages));
		registry.staleReads = registry.lag;
	}
	if (registry.failViewsAfterWrite) {
		[registry.passViews, registry.failViews] = registry.failViewsAfterWrite;
		delete registry.failViewsAfterWrite;
	}
	registry.slowViews = registry.slowViewsAfterWrite;
};
if (registry.fail === args[0] + ' ' + args.at(-1) || registry.fail === args[0]) {
	console.error('npm error code E500');
	process.exit(1);
}
if (args[0] === 'view' && registry.slowViews) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, registry.slowViews * 1000);
if (args[0] === 'view' && registry.passViews > 0) {
	registry.passViews--;
	save();
} else if (args[0] === 'view' && registry.failViews > 0) {
	registry.failViews--;
	save();
	console.error('npm error code E503');
	process.exit(1);
}
if (registry.refuse && registry.refuse.command === args.slice(0, 2).join(' ')) {
	console.error('npm error code ' + registry.refuse.code);
	console.error('npm error ' + registry.refuse.code.slice(1) + ' Forbidden - PUT https://registry.npmjs.org/-/package/' + args[2]);
	process.exit(1);
}
if (args[0] === 'view' && args[2] === 'dist-tags' && registry.race) {
	registry.reads = (registry.reads ?? 0) + 1;
	if (registry.reads === registry.race.onRead) {
		registry.packages[args[1]].versions[registry.race.version] = 'sha512-racer';
		registry.packages[args[1]].tags[registry.race.tag] = registry.race.version;
	}
	save();
}
if (args[0] === 'view') {
	let packages = registry.packages;
	if (registry.staleReads > 0) {
		registry.staleReads--;
		packages = registry.served;
		save();
	}
	const [spec, field] = [args[1], args[2]];
	const at = spec.lastIndexOf('@');
	if (field === 'dist.integrity') console.log(lookup(packages, spec.slice(0, at)).versions[spec.slice(at + 1)]);
	else if (field === 'versions') console.log(JSON.stringify(Object.keys(lookup(packages, spec).versions)));
	else if (field === 'dist-tags') {
		const tags = lookup(packages, spec).tags;
		console.log(JSON.stringify(registry.npm12 ? [tags] : tags) + (registry.dirtyViews ?? ''));
	}
} else if (args[0] === 'publish') {
	const archive = args[1];
	const tag = args.find((arg) => arg.startsWith('--tag=')).slice(6);
	const { name, version } = registry.archives[archive];
	if (registry.publishFails === 'before') process.exit(1);
	const integrity = 'sha512-' + createHash('sha512').update(fs.readFileSync(archive)).digest('base64');
	write();
	// The registry gives a new package's first version latest, whatever tag the publish names.
	registry.packages[name] ??= { versions: {}, tags: { latest: version } };
	registry.packages[name].versions[version] = integrity;
	registry.packages[name].tags[tag] = version;
	save();
	if (registry.publishFails === 'after') process.exit(1);
} else if (args[0] === 'dist-tag' && args[1] === 'add') {
	const at = args[2].lastIndexOf('@');
	write();
	pkg(args[2].slice(0, at)).tags[args[3]] = registry.racingWriter ?? args[2].slice(at + 1);
	save();
	console.log('+' + args[3] + ': ' + args[2]);
} else if (args[0] === 'dist-tag' && args[1] === 'rm') {
	// npm reads the tags afresh, not through the lagging view, before it removes one.
	if (!(args[3] in pkg(args[2]).tags)) {
		console.error('npm error ' + args[3] + ' is not a dist-tag on ' + args[2]);
		process.exit(1);
	}
	write();
	delete pkg(args[2]).tags[args[3]];
	save();
}
`
			);
			stub('npx', `#!/bin/sh\nshift 2\nexec "${semver}" "$@"\n`);
		}
		const current = () => JSON.parse(readFileSync(state, 'utf8')).packages;
		const calls = () => (existsSync(`${state}.log`) ? readFileSync(`${state}.log`, 'utf8') : '');
		// No sleeps, and a serve deadline already past.
		const quick = {
			RELEASE_NPM_POLL_SECONDS: '0',
			RELEASE_NPM_READBACK_DELAYS: '0 0 0',
			RELEASE_NPM_SERVE_DEADLINE: '0',
		};
		const waiting = () => ({ RELEASE_NPM_SERVE_DEADLINE: String(Math.floor(Date.now() / 1000) + 60) });

		// A registry holds at least the versions its tags name.
		const published = (tags, more = []) =>
			Object.fromEntries([...Object.values(tags), ...more].map((version) => [version, 'sha512-other']));

		function distTag(tags, version, more, extra) {
			registry({ harper: { versions: published(tags, more), tags } }, extra);
			const result = run('release-npm.sh', ['dist-tag', 'harper', version]);
			assert.strictEqual(result.status, 0, result.stderr);
			return result.stdout.trim();
		}

		const selections = [
			// [current dist-tags, version, chosen tag]
			[{ latest: '5.4.3' }, '5.5.0-alpha.1', 'next'],
			[{ latest: '5.4.3', next: '5.4.0-beta.4' }, '5.5.0-beta.1', 'next'],
			[{ latest: '5.4.3', next: '5.5.0-beta.2' }, '5.4.4-beta.1', 'next-5.4'],
			[{ latest: '5.4.3', next: '5.5.0-beta.2' }, '5.5.0-beta.1', 'tmp-publish-5.5.0-beta.1'],
			[{ latest: '5.4.3' }, '5.5.0', 'latest'],
			[{}, '5.5.0', 'latest'],
			[{ 'latest': '5.5.1', 'latest-5.4': '5.4.3' }, '5.4.4', 'latest-5.4'],
			[{ latest: '5.5.1' }, '5.4.4', 'latest-5.4'],
			[{ latest: '5.4.3' }, '5.4.2', 'tmp-publish-5.4.2'],
			[{ 'latest': '5.5.1', 'latest-5.4': '5.4.5' }, '5.4.4', 'tmp-publish-5.4.4'],
			// A line tag is created only once a newer line takes `latest`; until then the line's newest version
			// stands in for it, prereleases aside for a stable release.
			[{ latest: '5.6.0' }, '5.5.0', 'tmp-publish-5.5.0', ['5.5.0', '5.5.1']],
			[{ latest: '5.6.0' }, '5.5.2', 'latest-5.5', ['5.5.1', '5.5.3-beta.1']],
			[{ latest: '5.6.0', next: '5.7.0-beta.1' }, '5.5.3-beta.1', 'tmp-publish-5.5.3-beta.1', ['5.5.3']],
		];

		const selects = (extra) => {
			for (const [tags, version, expected, more] of selections) {
				assert.strictEqual(distTag(tags, version, more, extra), expected, `${version} over ${JSON.stringify(tags)}`);
			}
		};

		it('never moves latest with a prerelease, and moves no tag backwards', () => selects());

		it('chooses the same tags from the dist-tags npm 12.2 prints inside an array', () => selects({ npm12: true }));

		it('fails rather than read an unreadable registry as an empty one', () => {
			registry({ harper: { versions: {}, tags: { latest: '5.5.0' } } }, { fail: 'view' });
			const result = run('release-npm.sh', ['dist-tag', 'harper', '5.4.9']);
			assert.notStrictEqual(result.status, 0);
			assert.strictEqual(result.stdout.trim(), '');
			const publish = run('release-npm.sh', ['publish', 'harper', '5.4.9', join(dir, 'missing.tgz')]);
			assert.notStrictEqual(publish.status, 0);
			const promote = run('release-npm.sh', ['promote', 'harper', '5.4.9'], { env: quick });
			assert.notStrictEqual(promote.status, 0);
			assert.match(
				promote.stderr,
				/does not serve harper@5\.4\.9 by the deadline for this job \(its last read failed\)/
			);
			assert.doesNotMatch(calls(), /^(publish|dist-tag)/m);
		});

		function createsAPackage(extra) {
			const archive = join(dir, 'harperfast-harper-linux-x64-musl-5.5.0.tgz');
			writeFileSync(archive, 'the checked archive');
			const name = '@harperfast/harper-linux-x64-musl';
			registry({}, { archives: { [archive]: { name, version: '5.5.0' } }, ...extra });
			const preflight = run('release-npm.sh', ['preflight', name, '5.5.0', archive]);
			assert.strictEqual(preflight.status, 0, preflight.stderr);
			assert.match(preflight.stdout, /: absent; a publish now takes dist-tag latest/);
			const publish = run('release-npm.sh', ['publish', name, '5.5.0', archive]);
			assert.strictEqual(publish.status, 0, publish.stderr);
			const promote = run('release-npm.sh', ['promote', name, '5.5.0'], { env: quick });
			assert.strictEqual(promote.status, 0, promote.stderr);
			assert.deepStrictEqual(current()[name].tags, { latest: '5.5.0' });
		}

		it('creates a package npm has never had, such as a new platform package', () => createsAPackage());

		it('creates a package npm 12.2 has never had, as it does under npm 11', () => createsAPackage({ npm12: true }));

		it('fails to promote a platform package whose registry reads 404, writing no tag', () => {
			registry({});
			const result = run('release-npm.sh', ['promote', '@harperfast/harper-linux-x64-musl', '5.5.0'], { env: quick });
			assert.notStrictEqual(result.status, 0);
			assert.doesNotMatch(calls(), /^dist-tag add/m);
		});

		it('fails rather than read a 404 for harper, which always exists, as a package never published', () => {
			registry({});
			const result = run('release-npm.sh', ['dist-tag', 'harper', '5.5.0']);
			assert.notStrictEqual(result.status, 0);
			assert.match(result.stderr, /could not read the dist-tags of harper/);
		});

		describe('publish and promote', function () {
			let archive;
			beforeEach(() => {
				archive = join(dir, 'harper-5.5.0.tgz');
				writeFileSync(archive, 'the checked archive');
			});
			const integrity = () => `sha512-${createHash('sha512').update(readFileSync(archive)).digest('base64')}`;
			const archives = () => ({ archives: { [archive]: { name: 'harper', version: '5.5.0' } } });
			const publish = (extra) => {
				registry(
					{ harper: { versions: { '5.4.3': 'sha512-old' }, tags: { latest: '5.4.3' } } },
					{ ...archives(), ...extra }
				);
				return run('release-npm.sh', ['publish', 'harper', '5.5.0', archive]);
			};
			// The registry after publish, before promote: the version is live under the throwaway tag alone.
			const publishedUnder = (tags, extra) =>
				registry(
					{
						harper: {
							versions: { ...published(tags), '5.5.0': integrity() },
							tags: { ...tags, 'tmp-publish-5.5.0': '5.5.0' },
						},
					},
					{ ...archives(), ...extra }
				);
			const promote = (env) => run('release-npm.sh', ['promote', 'harper', '5.5.0'], { env: { ...quick, ...env } });
			const writes = () =>
				calls()
					.split('\n')
					.filter((call) => /^(publish|dist-tag)/.test(call));
			// The views of harper's dist-tags after this run's tag write, but for the one that settles the throwaway tag.
			const readBacks = () => {
				const log = calls().split('\n');
				const after = log.slice(log.findIndex((call) => call.startsWith('dist-tag add')) + 1);
				return after.filter((call) => call.startsWith('view harper dist-tags')).length - 1;
			};
			const beforePublish = (tags) => ({ harper: { versions: published(tags), tags } });

			it('publishes an absent version under the throwaway tag only, moving no tag', () => {
				const result = publish();
				assert.strictEqual(result.status, 0, result.stderr);
				assert.deepStrictEqual(writes(), [`publish ${archive} --access=public --tag=tmp-publish-5.5.0 --provenance`]);
				assert.deepStrictEqual(current().harper, {
					versions: { '5.4.3': 'sha512-old', '5.5.0': integrity() },
					tags: { 'latest': '5.4.3', 'tmp-publish-5.5.0': '5.5.0' },
				});
			});

			it('on a re-run, skips the version it already published', () => {
				assert.strictEqual(publish().status, 0);
				writeFileSync(`${state}.log`, '');
				const rerun = run('release-npm.sh', ['publish', 'harper', '5.5.0', archive]);
				assert.strictEqual(rerun.status, 0, rerun.stderr);
				assert.match(rerun.stdout, /already published with these contents/);
				assert.deepStrictEqual(writes(), []);
			});

			it('refuses a version the registry holds with other contents, publishing nothing', () => {
				registry({ harper: { versions: { '5.5.0': 'sha512-other' }, tags: { latest: '5.5.0' } } }, archives());
				const result = run('release-npm.sh', ['publish', 'harper', '5.5.0', archive]);
				assert.strictEqual(result.status, 1);
				assert.match(result.stderr, /already on the registry with other contents/);
				assert.deepStrictEqual(writes(), []);
			});

			it('counts a publish that reported failure but committed as published, and fails one that did not', () => {
				const committed = publish({ publishFails: 'after' });
				assert.strictEqual(committed.status, 0, committed.stderr);
				assert.match(committed.stdout, /on the registry despite the reported failure/);
				const failed = publish({ publishFails: 'before' });
				assert.strictEqual(failed.status, 1);
				assert.match(failed.stderr, /npm publish of harper@5\.5\.0 failed/);
			});

			it('points the tag it chooses from a fresh read, then removes the throwaway tag', () => {
				publishedUnder({ latest: '5.4.3' });
				const result = promote();
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.outputs.tag, 'latest');
				assert.deepStrictEqual(writes(), ['dist-tag add harper@5.5.0 latest', 'dist-tag rm harper tmp-publish-5.5.0']);
				assert.deepStrictEqual(current().harper.tags, { latest: '5.5.0' });
			});

			it('on a re-run, finds its tag already set and only settles the throwaway tag', () => {
				publishedUnder({ latest: '5.5.0' });
				const result = promote();
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.outputs.tag, 'latest');
				assert.deepStrictEqual(writes(), ['dist-tag rm harper tmp-publish-5.5.0']);
			});

			it('gives an older release no moving tag and removes the throwaway one, including one a dead run left', () => {
				publishedUnder({ latest: '5.5.1' });
				// A run that died between publish and promote left the throwaway tag on another version.
				const registryState = JSON.parse(readFileSync(state, 'utf8'));
				registryState.packages.harper.tags['tmp-publish-5.5.0'] = '5.5.1';
				writeFileSync(state, JSON.stringify(registryState));
				const result = promote();
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.outputs.tag, 'no moving tag');
				assert.deepStrictEqual(current().harper.tags, { latest: '5.5.1' });
			});

			it('leaves the tag to a newer release that moved it between this run’s choice and its write', () => {
				// dist-tags reads: the choice, then the read just before the write.
				publishedUnder({ latest: '5.4.3' }, { race: { onRead: 2, tag: 'latest', version: '5.5.2' } });
				const result = promote();
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.outputs.tag, 'no moving tag');
				assert.strictEqual(current().harper.tags.latest, '5.5.2');
				assert.deepStrictEqual(writes(), ['dist-tag rm harper tmp-publish-5.5.0']);
			});

			it('fails when another writer moves the tag back right after this run set it, still removing the throwaway tag', () => {
				publishedUnder({ latest: '5.4.3' }, { racingWriter: '5.4.3' });
				const result = promote();
				assert.strictEqual(result.status, 1);
				assert.match(
					result.stderr,
					/dist-tag latest of harper is not at 5\.5\.0 or newer \d+ s after this run set it \(it read 5\.4\.3\)/
				);
				assert.strictEqual(readBacks(), 4);
				assert.ok(!('tmp-publish-5.5.0' in current().harper.tags));
			});

			it('waits until the registry serves the version before it reads or writes a tag', () => {
				publishedUnder({ latest: '5.4.3' }, { served: beforePublish({ latest: '5.4.3' }), staleReads: 3 });
				const result = promote(waiting());
				assert.strictEqual(result.status, 0, result.stderr);
				assert.deepStrictEqual(calls().split('\n').slice(0, 5), [
					...Array(4).fill('view harper versions --fetch-timeout=30000 --fetch-retries=1 --json'),
					'view harper dist-tags --json',
				]);
				assert.deepStrictEqual(writes(), ['dist-tag add harper@5.5.0 latest', 'dist-tag rm harper tmp-publish-5.5.0']);
				assert.deepStrictEqual(current().harper.tags, { latest: '5.5.0' });
			});

			it('waits through a failed read, which shows nothing either way', () => {
				publishedUnder({ latest: '5.4.3' }, { failViews: 2 });
				const result = promote(waiting());
				assert.strictEqual(result.status, 0, result.stderr);
				assert.match(result.stderr, /E503/);
				assert.deepStrictEqual(current().harper.tags, { latest: '5.5.0' });
			});

			it('fails naming the version when the registry does not serve it by the deadline, after three reads, writing nothing', () => {
				publishedUnder({ latest: '5.4.3' }, { served: beforePublish({ latest: '5.4.3' }), staleReads: 1000 });
				const result = promote();
				assert.strictEqual(result.status, 1);
				assert.match(
					result.stderr,
					/the registry does not serve harper@5\.5\.0 by the deadline for this job \(its last read lists no 5\.5\.0\)/
				);
				assert.deepStrictEqual(
					calls().trim().split('\n'),
					Array(3).fill('view harper versions --fetch-timeout=30000 --fetch-retries=1 --json')
				);
			});

			it('reads its write again while the registry still serves the tag without it', () => {
				publishedUnder({}, { lag: 2 });
				const result = promote();
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.outputs.tag, 'latest');
				assert.strictEqual(readBacks(), 3);
				assert.deepStrictEqual(writes(), ['dist-tag add harper@5.5.0 latest', 'dist-tag rm harper tmp-publish-5.5.0']);
				assert.deepStrictEqual(current().harper.tags, { latest: '5.5.0' });
			});

			it('stops reading and leaves the tag when a newer release takes it while the registry lags', () => {
				publishedUnder({ latest: '5.4.3' }, { lag: 1, racingWriter: '5.5.2' });
				const result = promote();
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.outputs.tag, 'no moving tag');
				assert.match(result.stdout, /moved on to the newer 5\.5\.2/);
				assert.strictEqual(readBacks(), 2);
			});

			it('fails when the registry still serves the older tag after every re-read, still removing the throwaway tag', () => {
				publishedUnder({ latest: '5.4.3' }, { lag: 100 });
				const result = promote();
				assert.strictEqual(result.status, 1);
				assert.match(
					result.stderr,
					/dist-tag latest of harper is not at 5\.5\.0 or newer \d+ s after this run set it \(it read 5\.4\.3\)/
				);
				assert.strictEqual(readBacks(), 4);
				assert.deepStrictEqual(current().harper.tags, { latest: '5.5.0' });
			});

			it('stops re-reading at its time limit even with delays left', () => {
				publishedUnder({ latest: '5.4.3' }, { lag: 100 });
				const result = promote({ RELEASE_NPM_READBACK_SECONDS: '0' });
				assert.strictEqual(result.status, 1);
				assert.strictEqual(readBacks(), 1);
			});

			it('counts the time a read takes against its time limit', () => {
				publishedUnder({ latest: '5.4.3' }, { lag: 100, slowViewsAfterWrite: 1.2 });
				const result = promote({ RELEASE_NPM_READBACK_SECONDS: '1' });
				assert.strictEqual(result.status, 1);
				assert.strictEqual(readBacks(), 1);
			});

			it('reports what it last read when the registry stops answering during the re-reads', () => {
				publishedUnder({ latest: '5.4.3' }, { racingWriter: '5.4.3', failViewsAfterWrite: [1, 10] });
				const result = promote();
				assert.strictEqual(result.status, 1);
				assert.match(
					result.stderr,
					/is not at 5\.5\.0 or newer \d+ s after this run set it \(its last read failed; before that, it read 5\.4\.3\)/
				);
			});

			it('promotes through the dist-tags npm 12.2 prints inside an array: its choice, its re-reads and the throwaway tag', () => {
				publishedUnder({}, { lag: 2, npm12: true });
				const result = promote();
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.outputs.tag, 'latest');
				assert.match(result.stdout, /harper@5\.5\.0: dist-tag latest/);
				assert.strictEqual(readBacks(), 3);
				assert.deepStrictEqual(writes(), ['dist-tag add harper@5.5.0 latest', 'dist-tag rm harper tmp-publish-5.5.0']);
				assert.deepStrictEqual(current().harper.tags, { latest: '5.5.0' });
			});

			it('leaves the tag to a newer release when npm 12.2 prints the tags inside an array', () => {
				publishedUnder({ latest: '5.4.3' }, { npm12: true, lag: 1, racingWriter: '5.5.2' });
				const result = promote();
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.outputs.tag, 'no moving tag');
				assert.match(result.stdout, /moved on to the newer 5\.5\.2/);
			});

			it('still fails on a stale tag after every re-read when npm 12.2 prints the tags inside an array', () => {
				publishedUnder({ latest: '5.4.3' }, { npm12: true, lag: 100 });
				const result = promote();
				assert.strictEqual(result.status, 1);
				assert.match(
					result.stderr,
					/dist-tag latest of harper is not at 5\.5\.0 or newer \d+ s after this run set it \(it read 5\.4\.3\)/
				);
				assert.strictEqual(readBacks(), 4);
			});

			it('takes output that is not one whole JSON value as no read, and writes no tag', () => {
				for (const [npm12, dirtyViews, message] of [
					[false, '\n{', /unreadable dist-tags/],
					[true, '\n{', /unreadable dist-tags/],
					// A second complete value must not be dropped for the first, or the last one read for the tags.
					[false, '\n{"latest":"5.6.0"}', /more than one JSON value/],
					[true, '\n{"latest":"5.6.0"}', /more than one JSON value/],
				]) {
					publishedUnder({ latest: '5.4.3' }, { npm12, dirtyViews });
					writeFileSync(`${state}.log`, '');
					const result = promote();
					assert.strictEqual(result.status, 1, `npm12: ${npm12}, ${dirtyViews}`);
					assert.match(result.stderr, message, `npm12: ${npm12}, ${dirtyViews}`);
					assert.deepStrictEqual(writes(), [], `npm12: ${npm12}, ${dirtyViews}`);
				}
			});

			it('says which npmjs.com setting to fix for the credential the step has when the registry refuses a write', () => {
				for (const [command, code, what, token, setting] of [
					[
						'dist-tag add',
						'E401',
						'point dist-tag latest of harper at 5\\.5\\.0',
						undefined,
						'authenticates through trusted publishing: on npmjs\\.com, harper needs a trusted publisher .*Allow npm dist-tag',
					],
					[
						'dist-tag rm',
						'E403',
						'remove dist-tag tmp-publish-5\\.5\\.0 from harper',
						'npm-token',
						'authenticates with NPM_TOKEN: on npmjs\\.com, it must be a valid token that harper',
					],
					[
						'dist-tag rm',
						'E401',
						'remove dist-tag tmp-publish-5\\.5\\.0 from harper',
						'',
						'authenticates with NPM_TOKEN, which is empty',
					],
					[
						'dist-tag add',
						'E403',
						'point dist-tag latest of harper at 5\\.5\\.0',
						'XXXXX-XXXXX-XXXXX-XXXXX',
						'authenticates through trusted publishing',
					],
				]) {
					publishedUnder({ latest: '5.4.3' }, { refuse: { command, code } });
					const result = promote({ NODE_AUTH_TOKEN: token });
					assert.strictEqual(result.status, 1, command);
					assert.match(result.stderr, new RegExp(`npm error code ${code}`), command);
					assert.match(
						result.stderr,
						new RegExp(`npm refused to ${what} \\(${code}\\)\\. This step ${setting}`),
						command
					);
				}
			});

			it('counts a throwaway tag an earlier attempt removed as removed, though a lagging read still lists it', () => {
				const tags = { 'latest': '5.5.0', 'tmp-publish-5.5.0': '5.5.0' };
				registry(
					{ harper: { versions: { '5.5.0': integrity() }, tags: { latest: '5.5.0' } } },
					{ served: { harper: { versions: { '5.5.0': integrity() }, tags } }, staleReads: 100 }
				);
				const result = promote();
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.outputs.tag, 'latest');
				assert.match(result.stdout, /dist-tag tmp-publish-5\.5\.0 of harper was already removed/);
			});

			it('reports no moving tag when a newer release takes the tag right after this run set it', () => {
				publishedUnder({ latest: '5.4.3' }, { racingWriter: '5.5.2' });
				const result = promote();
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.outputs.tag, 'no moving tag');
				assert.match(result.stdout, /moved on to the newer 5\.5\.2/);
			});

			it('preflight fails on conflicting contents, and only warns in a dry run', () => {
				registry({ harper: { versions: { '5.5.0': 'sha512-other' }, tags: { latest: '5.5.0' } } });
				const live = run('release-npm.sh', ['preflight', 'harper', '5.5.0', archive]);
				assert.strictEqual(live.status, 1);
				const dryRun = run('release-npm.sh', ['preflight', 'harper', '5.5.0', archive], { env: { DRY_RUN: 'true' } });
				assert.strictEqual(dryRun.status, 0, dryRun.stderr);
				assert.match(dryRun.stdout, /::warning::harper@5\.5\.0 is already on the registry/);
				assert.deepStrictEqual(writes(), []);
			});
		});

		// Images are tagged after npm has published the version.
		function movesImageTags(extra) {
			const aliases = (tags, version, more = []) => {
				registry({ harper: { versions: published(tags, [version, ...more]), tags } }, extra);
				const result = run('release-npm.sh', ['image-aliases', version]);
				assert.strictEqual(result.status, 0, result.stderr);
				return result.outputs;
			};
			const moves = (latest, major, minor) => ({ latest: `${latest}`, major: `${major}`, minor: `${minor}` });
			assert.deepStrictEqual(aliases({ latest: '5.4.3' }, '5.5.0'), moves(true, true, true));
			assert.deepStrictEqual(aliases({ latest: '5.5.1' }, '5.4.4'), moves(false, false, true));
			assert.deepStrictEqual(
				aliases({ 'latest': '5.5.1', 'latest-5.4': '5.4.5' }, '5.4.4'),
				moves(false, false, false)
			);
			assert.deepStrictEqual(aliases({ latest: '5.4.3' }, '5.5.0-beta.1'), moves(false, false, false));
			// 5.5 never had a line tag: its newest shipped version still holds the minor tag.
			assert.deepStrictEqual(aliases({ latest: '5.6.0' }, '5.5.0', ['5.5.1']), moves(false, false, false));
			// The newest 5.x after 6.0 moves the major tag, but not latest.
			assert.deepStrictEqual(aliases({ latest: '6.0.0' }, '5.6.1', ['5.6.0']), moves(false, true, true));
			// A newer version published but never promoted (its promotion failed) does not hold the major tag back.
			assert.deepStrictEqual(aliases({ latest: '5.5.0' }, '5.5.1', ['5.5.2']), moves(true, true, true));
			// For an older major, every published version counts, as it does for a line with no tag: a newer patch that
			// is published but not promoted keeps the major tag until it is.
			assert.deepStrictEqual(
				aliases({ 'latest': '6.0.0', 'latest-5.5': '5.5.1', 'tmp-publish-5.5.2': '5.5.2' }, '5.5.1', ['5.5.0']),
				moves(false, false, true)
			);
		}

		it('moves floating image tags only as far as harper moves on npm', () => movesImageTags());

		it('moves the same image tags from the dist-tags npm 12.2 prints inside an array', () =>
			movesImageTags({ npm12: true }));
	});

	describe('release-image-tags.sh', function () {
		const image = 'harperfast/harper-pro';
		// A registry in two files. `create` composes an index from its sources ({"of":[...]}, a tag source standing for
		// that tag's index) and, unless --dry-run, stores it under each -t; `inspect --raw` answers from DOCKER_EXISTING
		// ("ref=index ...") first.
		beforeEach(() => {
			const store = join(dir, 'store');
			writeFileSync(store, '');
			stub(
				'docker',
				`#!/bin/bash
echo "$*" >> "${join(dir, 'docker.log')}"
lookup() {
	for entry in $DOCKER_EXISTING; do
		if [ "\${entry%%=*}" = "$1" ]; then echo "\${entry#*=}"; return 0; fi
	done
	grep -m1 "^$1 " "${store}" | cut -d' ' -f2-
}
if [ "$3" = inspect ]; then
	ref=\${@: -1}
	found=$(lookup "$ref")
	if [ -n "$found" ]; then
		if [ -n "$DOCKER_WARN" ]; then echo "WARNING: $DOCKER_WARN" >&2; fi
		echo "$found"; exit 0
	fi
	if [ -n "$DOCKER_ERROR" ]; then echo "ERROR: $DOCKER_ERROR" >&2; exit 1; fi
	echo "ERROR: docker.io/$ref: not found" >&2; exit 1
fi
if [ "$3" = create ]; then
	shift 3
	tags=() sources=() dry=false
	while [ $# -gt 0 ]; do
		case "$1" in
			-t) tags+=("$2"); shift ;;
			--dry-run) dry=true ;;
			*) sources+=("$1") ;;
		esac
		shift
	done
	index=$(printf '%s\n' "\${sources[@]}" | jq -R . | jq -s -c '{of: .}')
	if [ "$dry" = true ]; then echo "$index"; exit 0; fi
	for tag in "\${tags[@]}"; do echo "$tag $index" >> "${store}"; done
fi
`
			);
			mkdirSync(join(dir, 'digests'));
		});
		// The tag and source arguments of each pushing create, without the image name.
		const creates = () =>
			readFileSync(join(dir, 'docker.log'), 'utf8')
				.split('\n')
				.filter((line) => line.includes(' create ') && !line.includes('--dry-run'))
				.map((line) =>
					line.replace('buildx imagetools create ', '').replaceAll(`${image}:`, '').replaceAll(`${image}@`, '@')
				);
		const tag = (variant, { latest = true, major = true, minor = true, env = {} } = {}) =>
			run('release-image-tags.sh', [image, '5.5.0', 'abcdef0123456789', `${variant},digests=${join(dir, 'digests')}`], {
				env: { LATEST: `${latest}`, MAJOR: `${major}`, MINOR: `${minor}`, ...env },
			});
		const defaultNode = 'suffix=-node26,plain=true,latest=false,platforms=2';
		const indexOf = (...digests) => JSON.stringify({ of: digests.map((digest) => `${image}@sha256:${digest}`) });

		it('tags this run’s digests when the version is new, requiring every platform', () => {
			writeFileSync(join(dir, 'digests', 'aaa'), '');
			const short = tag(defaultNode);
			assert.strictEqual(short.status, 1);
			assert.match(short.stderr, /holds 1 platform images for harperfast\/harper-pro-node26, expected 2/);
			writeFileSync(join(dir, 'digests', 'bbb'), '');
			const result = tag(defaultNode);
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(creates(), [
				'-t 5.5.0-node26 -t 5.5-node26 -t 5-node26 -t sha-abcdef0-node26 -t 5.5.0 -t 5.5 -t 5 -t latest -t sha-abcdef0 @sha256:aaa @sha256:bbb',
			]);
		});

		it('gives latest only to the plain tags and to a variant that takes latest<suffix>', () => {
			writeFileSync(join(dir, 'digests', 'aaa'), '');
			assert.strictEqual(tag('suffix=-node22,plain=false,latest=false,platforms=1').status, 0);
			assert.strictEqual(tag('suffix=-pc,plain=false,latest=true,platforms=1').status, 0);
			assert.strictEqual(tag('suffix=,plain=false,latest=false,platforms=1').status, 0);
			assert.deepStrictEqual(creates(), [
				'-t 5.5.0-node22 -t 5.5-node22 -t 5-node22 -t sha-abcdef0-node22 @sha256:aaa',
				'-t 5.5.0-pc -t 5.5-pc -t 5-pc -t latest-pc -t sha-abcdef0-pc @sha256:aaa',
				'-t 5.5.0 -t 5.5 -t 5 -t latest -t sha-abcdef0 @sha256:aaa',
			]);
		});

		it('moves only the floating tags npm moved', () => {
			writeFileSync(join(dir, 'digests', 'aaa'), '');
			const result = tag('suffix=-pc,plain=false,latest=true,platforms=1', { latest: false, major: false });
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(creates(), ['-t 5.5.0-pc -t 5.5-pc -t sha-abcdef0-pc @sha256:aaa']);
		});

		it('on a re-run, finds its own index under the version tag and finishes the other tags', () => {
			writeFileSync(join(dir, 'digests', 'aaa'), '');
			writeFileSync(join(dir, 'digests', 'bbb'), '');
			// A warning on stderr is not part of the index.
			const result = tag(defaultNode, {
				env: { DOCKER_EXISTING: `${image}:5.5.0-node26=${indexOf('aaa', 'bbb')}`, DOCKER_WARN: 'rate limit near' },
			});
			assert.strictEqual(result.status, 0, result.stderr);
			assert.strictEqual(creates().length, 1);
		});

		it('refuses a variant whose version tag already names another image, writing nothing', () => {
			writeFileSync(join(dir, 'digests', 'rebuilt'), '');
			writeFileSync(join(dir, 'digests', 'bbb'), '');
			for (const existing of [`5.5.0-node26=${indexOf('aaa', 'bbb')}`, `5.5.0=${indexOf('aaa', 'bbb')}`]) {
				const result = tag(defaultNode, { env: { DOCKER_EXISTING: `${image}:${existing}` } });
				assert.strictEqual(result.status, 1);
				assert.match(result.stderr, /already names another image than this run's checked digests; refusing/);
			}
			assert.deepStrictEqual(creates(), []);
		});

		it('stops when it cannot tell whether the version exists', () => {
			writeFileSync(join(dir, 'digests', 'aaa'), '');
			writeFileSync(join(dir, 'digests', 'bbb'), '');
			const result = tag(defaultNode, { env: { DOCKER_ERROR: 'unauthorized: authentication required' } });
			assert.strictEqual(result.status, 1);
			assert.match(result.stderr, /could not tell whether harperfast\/harper-pro:5\.5\.0-node26 exists/);
			assert.deepStrictEqual(creates(), []);
		});
	});

	describe('release-notes.sh', function () {
		it('lists first-parent changes since the previous stable release, Pro-only ones apart', () => {
			const repo = join(dir, 'repo');
			mkdirSync(repo);
			const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 10_000 }).trim();
			const commit = (message, path) => {
				mkdirSync(dirname(join(repo, path)), { recursive: true });
				writeFileSync(join(repo, path), message);
				git('add', '.');
				git('commit', '-qm', message);
			};
			git('init', '-q');
			git('config', 'user.name', 'Release fixture');
			git('config', 'user.email', 'release@example.invalid');
			git('config', 'commit.gpgSign', 'false');
			git('config', 'tag.gpgSign', 'false');
			commit('Before the last release', 'core.txt');
			git('tag', '-a', 'v1.1.0', '-m', 'v1.1.0');
			commit('Fix core', 'core.txt');
			commit('Fix replication', 'pro/replication.txt');
			git('tag', '-a', 'v1.2.0-rc.1', '-m', 'v1.2.0-rc.1');
			commit('Release v1.2.0', 'package.json');
			const notes = run('release-notes.sh', ['v1.2.0', 'true'], {
				cwd: repo,
				env: { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'HarperFast/harper' },
			});
			assert.strictEqual(notes.status, 0, notes.stderr);
			assert.strictEqual(
				notes.stdout,
				'## Harper\n\n- Fix core\n\n## Harper Pro\n\n- Fix replication\n\n' +
					'**Full Changelog**: https://github.com/HarperFast/harper/compare/v1.1.0...v1.2.0\n'
			);
			const prerelease = run('release-notes.sh', ['v1.2.0-rc.2', 'false'], { cwd: repo });
			assert.match(prerelease.stdout, /^## What's Changed\n\n\*\*Full Changelog\*\*/);
			assert.match(prerelease.stdout, /compare\/v1\.2\.0-rc\.1\.\.\.v1\.2\.0-rc\.2/);
		});
	});

	describe('release.yaml', function () {
		const jobs = release.jobs;
		const usesSecret = (value) => JSON.stringify(value ?? {}).includes('secrets.');

		it('writes nothing in a dry run: every step with a credential is gated on a live run', () => {
			for (const [name, job] of Object.entries(jobs)) {
				// report is gated on the event instead, asserted below.
				const liveJob = /needs\.plan\.outputs\.dry-run == 'false'/.test(job.if ?? '') || name === 'report';
				if (job.uses) {
					if (usesSecret(job.secrets)) {
						assert.match(JSON.stringify(job.secrets), /needs\.plan\.outputs\.dry-run == 'false' && secrets\./, name);
					}
					continue;
				}
				for (const step of job.steps) {
					if (!usesSecret(step)) continue;
					assert.ok(
						liveJob || step.if === "env.PUSH == 'true'",
						`${name}: "${step.name ?? step.uses}" can run in a dry run`
					);
				}
				const push = job.steps.find((step) => /push=/.test(step.with?.outputs ?? ''));
				if (push) {
					assert.match(
						push.with.outputs,
						/\$\{\{ env\.PUSH == 'true' && ',push-by-digest=true,name-canonical=true,push=true' \|\| '' \}\}$/,
						name
					);
					assert.strictEqual(job.env.PUSH, "${{ needs.plan.outputs.dry-run == 'false' }}", name);
				}
			}
			for (const writer of [
				'draft',
				'npm',
				'npm-tags',
				'core-image-tags',
				'pro-image-tags',
				'certify-openshift',
				'announce',
			]) {
				assert.match(jobs[writer].if, /needs\.plan\.outputs\.dry-run == 'false'/, writer);
			}
			assert.match(
				jobs.report.if,
				/github\.event_name != 'pull_request' && !\(github\.event_name == 'workflow_dispatch' && inputs\.dry-run\)/
			);
		});

		it('builds Pro only from a tree with pro/, and publishes only what verify checked', () => {
			for (const builder of ['pro-image', 'pc-image']) {
				assert.match(jobs[builder].if, /needs\.plan\.outputs\.has-pro == 'true'/, builder);
			}
			assert.match(
				jobs.npm.steps.find((step) => step.name === 'Publish @harperfast/harper-pro').if,
				/HAS_PRO == 'true'/
			);
			assert.match(jobs['npm-tags'].steps.find((step) => step.id === 'pro').if, /HAS_PRO == 'true'/);
			for (const publisher of ['npm', 'core-image', 'pro-image', 'pc-image']) {
				assert.ok([jobs[publisher].needs].flat().includes('verify'), publisher);
				assert.match(jobs[publisher].if, /needs\.verify\.result == 'success'/, publisher);
			}
		});

		it('tags images only once all of npm is done, since floating image tags follow the npm dist-tag', () => {
			assert.ok(jobs['npm-tags'].needs.includes('npm'));
			assert.match(jobs['npm-tags'].if, /needs\.npm\.result == 'success'/);
			for (const tagger of ['core-image-tags', 'pro-image-tags']) {
				assert.ok(jobs[tagger].needs.includes('npm-tags'), tagger);
				assert.match(jobs[tagger].if, /needs\.npm-tags\.result == 'success'/, tagger);
			}
		});

		it('moves floating tags one release at a time, without holding up builds or each other’s repositories', () => {
			const writes = (job) => /release-npm\.sh promote|release-image-tags\.sh/.test(JSON.stringify(job.steps ?? []));
			const writers = Object.entries(jobs).filter(([, job]) => writes(job));
			assert.deepStrictEqual(writers.map(([name]) => name).sort(), ['core-image-tags', 'npm-tags', 'pro-image-tags']);
			const groups = [];
			for (const [name, job] of writers) {
				// Shared across releases: a group keyed by the tag, ref or run would let two releases write at once.
				assert.strictEqual(job.concurrency['cancel-in-progress'], false, name);
				// GitHub's default keeps one pending job per group and cancels it when another arrives.
				assert.strictEqual(job.concurrency.queue, 'max', name);
				assert.doesNotMatch(job.concurrency.group, /github\.|needs\.|inputs\./, name);
				const legs = job.strategy?.matrix?.include ?? [{}];
				for (const leg of legs) {
					groups.push(job.concurrency.group.replace(/\$\{\{ matrix\.(\w+) \}\}/g, (_, key) => leg[key]));
				}
			}
			assert.strictEqual(new Set(groups).size, groups.length, groups.join(', '));
			assert.ok(groups.includes('release-image-tags-harperfast/harper'));
			for (const name of ['npm', 'package', 'verify', 'core-image', 'pro-image', 'pc-image']) {
				assert.strictEqual(jobs[name].concurrency, undefined, name);
			}
		});

		it('tags every variant it can when one of a repository’s variants fails', () => {
			const step = jobs['pro-image-tags'].steps.find((candidate) => candidate.name === 'Tag the images');
			const work = join(dir, 'work');
			mkdirSync(join(work, '.github/scripts'), { recursive: true });
			writeFileSync(
				join(work, '.github/scripts/release-image-tags.sh'),
				`#!/bin/bash\necho "$4" >> "${join(dir, 'tagged')}"\n[[ "$4" != *-node24* ]]\n`
			);
			chmodSync(join(work, '.github/scripts/release-image-tags.sh'), 0o755);
			const result = spawnSync('bash', ['-e', '-c', step.run], {
				cwd: work,
				env: {
					...process.env,
					IMAGE: 'harperfast/harper-pro',
					VARIANTS: 'suffix=-node22 suffix=-node24 suffix=-node26',
				},
				encoding: 'utf8',
			});
			assert.strictEqual(result.status, 1);
			assert.deepStrictEqual(readFileSync(join(dir, 'tagged'), 'utf8').trim().split('\n'), [
				'suffix=-node22',
				'suffix=-node24',
				'suffix=-node26',
			]);
		});

		it('checks out every file a job reads before its first step needs it', () => {
			for (const [name, job] of Object.entries(jobs)) {
				const checkout = job.steps?.find((step) => step.uses?.startsWith('actions/checkout'));
				const nodeVersion = job.steps?.find((step) => step.uses?.startsWith('actions/setup-node'))?.with?.[
					'node-version-file'
				];
				if (!checkout?.with?.['sparse-checkout'] || !nodeVersion) continue;
				// Cone mode always includes the root's files; a non-cone pattern list must name it.
				if (checkout.with['sparse-checkout-cone-mode'] === false) {
					assert.ok(checkout.with['sparse-checkout'].split('\n').includes(nodeVersion), `${name} omits ${nodeVersion}`);
				}
			}
		});

		it('checks out the scripts a non-cone sparse job runs', () => {
			const repo = join(dir, 'sparse');
			mkdirSync(repo);
			const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 10_000 });
			git('init', '-q');
			git('config', 'user.name', 'Release fixture');
			git('config', 'user.email', 'release@example.invalid');
			git('config', 'commit.gpgSign', 'false');
			for (const [name, job] of Object.entries(jobs)) {
				const checkout = job.steps?.find((step) => step.uses?.startsWith('actions/checkout'));
				if (checkout?.with?.['sparse-checkout-cone-mode'] !== false) continue;
				const needed = [...new Set(JSON.stringify(job.steps).match(/\.github\/scripts\/[\w.-]+\.sh/g))];
				for (const file of [...needed, '.node-version', 'unrelated/file']) {
					mkdirSync(dirname(join(repo, file)), { recursive: true });
					writeFileSync(join(repo, file), '');
				}
				git('add', '.');
				git('commit', '-qm', name);
				git('sparse-checkout', 'set', '--no-cone', ...checkout.with['sparse-checkout'].trim().split('\n'));
				for (const file of needed) assert.ok(existsSync(join(repo, file)), `${name} does not check out ${file}`);
				assert.ok(!existsSync(join(repo, 'unrelated/file')), `${name}'s sparse checkout is not sparse`);
			}
		});

		it('runs only scripts that are executable', () => {
			const scriptsRun = new Set(JSON.stringify(release).match(/\.github\/scripts\/[\w.-]+\.sh/g));
			assert.ok(scriptsRun.size >= 5);
			for (const script of scriptsRun) {
				const mode = execFileSync('git', ['ls-files', '-s', '--', script], { cwd: ROOT, encoding: 'utf8' }).split(
					' '
				)[0];
				assert.strictEqual(mode, '100755', `${script} is ${mode || 'not tracked'}`);
			}
		});

		it('never cancels a live run, and keys each release apart', () => {
			assert.match(release.concurrency.group, /format\('release-publish-\{0\}', github\.ref\)/);
			assert.match(release.concurrency.group, /format\('release-prepare-\{0\}', github\.ref\)/);
			assert.strictEqual(
				release.concurrency['cancel-in-progress'],
				"${{ github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch' && inputs.dry-run }}"
			);
		});

		const report = (env = {}) => {
			const step = jobs.report.steps.find((candidate) => candidate.id === 'message');
			const output = join(dir, 'output');
			writeFileSync(output, '');
			const result = spawnSync('bash', ['-e', '-c', step.run], {
				env: {
					...process.env,
					GITHUB_OUTPUT: output,
					TAG: 'v5.5.0',
					VERSION: '5.5.0',
					PLAN: 'success',
					PREPARE: 'false',
					PUBLISH: 'true',
					HAS_PRO: 'true',
					VERIFY: 'success',
					NPM_PUBLISH: 'success',
					NPM_TAGS: 'success',
					NPM_HARPER: 'latest',
					NPM_ALIAS: 'latest',
					NPM_PRO: 'no moving tag',
					CORE_BUILD: 'failure',
					CORE_IMAGE: 'skipped',
					PRO_BUILD: 'success',
					PRO_IMAGES: 'success',
					PC_BUILD: 'failure',
					CERTIFY: 'skipped',
					RUN: 'https://example.invalid/run',
					...env,
				},
				encoding: 'utf8',
			});
			assert.strictEqual(result.status, 0, result.stderr);
			const payload = JSON.parse(readFileSync(output, 'utf8').trim().slice('payload='.length));
			return { text: payload.text, lines: payload.blocks[1].elements.map((element) => element.text) };
		};

		it('reports an image build that failed before its tag job, and names no throwaway npm tag', () => {
			const { text, lines } = report();
			assert.strictEqual(text, 'Harper v5.5.0 release failed');
			assert.ok(lines.includes(':x: Docker Hub: harperfast/harper'), lines.join('\n'));
			assert.ok(lines.includes(':x: Docker Hub: harperfast/harper-pro -pc'), lines.join('\n'));
			assert.ok(lines.includes(':white_check_mark: Docker Hub: harperfast/harper-pro, -gpu and -openshift'));
			assert.ok(lines.some((line) => line.includes('@harperfast/harper-pro@5.5.0 (no moving tag)')));
		});

		it('reports npm failed when either its publish or its tags failed', () => {
			const tagsFailed = report({ NPM_TAGS: 'failure', NPM_HARPER: '', CORE_BUILD: 'success', PC_BUILD: 'skipped' });
			assert.strictEqual(tagsFailed.text, 'Harper v5.5.0 release failed');
			assert.ok(tagsFailed.lines[0].startsWith(':x: npm: harper@5.5.0 (unconfirmed)'), tagsFailed.lines[0]);
			const publishFailed = report({ NPM_PUBLISH: 'failure', NPM_TAGS: 'skipped', CORE_BUILD: 'success' });
			assert.ok(publishFailed.lines[0].startsWith(':x: npm:'), publishFailed.lines[0]);
		});

		it('says so when the release was published while this run prepared it', () => {
			const { lines } = report({ PREPARE: 'true', PUBLISH: 'false', DRAFT: 'success', DRAFT_STATE: 'published' });
			assert.match(lines[0], /published while this run prepared it/);
			const draft = report({ PREPARE: 'true', PUBLISH: 'false', DRAFT: 'success', DRAFT_STATE: 'draft' });
			assert.match(draft.lines[0], /waiting for review/);
		});

		it('leaves a complete draft as it is, and never patches an incomplete one', () => {
			const step = jobs.draft.steps.find((candidate) => candidate.run);
			const packages = join(dir, 'release/release-packages');
			mkdirSync(packages, { recursive: true });
			for (const asset of ['harper-5.5.0.tgz', 'harperfast-harper-5.5.0.tgz', 'release-manifest.json']) {
				writeFileSync(join(packages, asset), '');
			}
			writeFileSync(join(dir, 'release/release-notes.md'), '');
			// gh applies --jq to GH_RELEASE_JSON, the release as the API returns it.
			stub(
				'gh',
				`#!/bin/bash
echo "$*" >> "${join(dir, 'gh.log')}"
while [ $# -gt 0 ]; do
	if [ "$1" = --jq ]; then jq -r "$2" <<< "$GH_RELEASE_JSON"; fi
	shift
done
`
			);
			const draft = (assets, isDraft = true) => {
				rmSync(join(dir, 'gh.log'), { force: true });
				const output = join(dir, 'output');
				writeFileSync(output, '');
				const result = spawnSync('bash', ['-e', '-c', step.run], {
					cwd: dir,
					env: {
						...process.env,
						PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`,
						RUNNER_TEMP: dir,
						GITHUB_OUTPUT: output,
						TAG: 'v5.5.0',
						PRERELEASE: 'false',
						GH_RELEASE_JSON: JSON.stringify({
							isDraft,
							assets: assets.map(([name, state = 'uploaded']) => ({ name, state })),
						}),
					},
					encoding: 'utf8',
				});
				return {
					status: result.status,
					stdout: result.stdout,
					stderr: result.stderr,
					calls: readFileSync(join(dir, 'gh.log'), 'utf8'),
					output: readFileSync(output, 'utf8'),
				};
			};
			const writes = /^release (upload|create|edit|delete)/m;
			const complete = [['harper-5.5.0.tgz'], ['harperfast-harper-5.5.0.tgz'], ['release-manifest.json']];
			const kept = draft(complete);
			assert.strictEqual(kept.status, 0, kept.stderr);
			assert.doesNotMatch(kept.calls, writes);
			assert.strictEqual(kept.output, 'state=draft\n');
			assert.strictEqual(draft([['sbom.json'], ...complete]).status, 0);
			// An upload that never finished is listed with its name but holds no bytes.
			for (const [incomplete, lacking] of [
				[[['harper-5.5.0.tgz']], 'harperfast-harper-5.5.0.tgz, release-manifest.json'],
				[
					[['harper-5.5.0.tgz'], ['harperfast-harper-5.5.0.tgz', 'starter'], ['release-manifest.json']],
					'harperfast-harper-5.5.0.tgz',
				],
			]) {
				const result = draft(incomplete);
				assert.strictEqual(result.status, 1);
				assert.ok(
					result.stdout.includes(`::error::the v5.5.0 draft lacks ${lacking}; delete the draft, then re-run this job`),
					result.stdout
				);
				assert.doesNotMatch(result.calls, writes);
			}
			const published = draft(complete, false);
			assert.strictEqual(published.status, 0, published.stderr);
			assert.doesNotMatch(published.calls, writes);
			assert.strictEqual(published.output, 'state=published\n');
		});

		it('grants each job only the token scopes it uses', () => {
			assert.deepStrictEqual(release.permissions, {});
			for (const [name, job] of Object.entries(jobs)) {
				assert.ok(job.permissions, `${name} states no permissions`);
				const expected =
					name === 'draft'
						? { contents: 'write' }
						: name === 'npm' || name === 'npm-tags'
							? { 'contents': 'read', 'id-token': 'write' }
							: ['announce', 'report', 'certify-openshift'].includes(name)
								? {}
								: { contents: 'read' };
				assert.deepStrictEqual(job.permissions, expected, name);
			}
		});

		it('publishes and tags harper, its alias and Pro through trusted publishing alone, and the rest with the token', () => {
			const token = (step) => step.env?.NODE_AUTH_TOKEN;
			const publishing = jobs.npm.steps.filter((step) => /release-npm\.sh publish/.test(step.run ?? ''));
			const trusted = publishing.filter((step) =>
				/publish (harper|@harperfast\/harper|@harperfast\/harper-pro) /.test(step.run)
			);
			assert.deepStrictEqual(
				trusted.map((step) => step.name),
				['Publish harper', 'Publish @harperfast/harper', 'Publish @harperfast/harper-pro']
			);
			for (const step of trusted) assert.strictEqual(token(step), undefined, step.name);
			const platform = publishing.find((step) => step.name === 'Publish the platform packages');
			assert.strictEqual(token(platform), '${{ secrets.NPM_TOKEN }}');
			const promoting = jobs['npm-tags'].steps.filter((step) => /release-npm\.sh promote/.test(step.run ?? ''));
			assert.deepStrictEqual(
				promoting.map((step) => step.id ?? step.name),
				['Platform packages', 'harper', 'alias', 'pro']
			);
			assert.strictEqual(token(promoting[0]), '${{ secrets.NPM_TOKEN }}');
			for (const step of promoting.slice(1)) assert.strictEqual(token(step), undefined, step.id);
			for (const name of ['npm', 'npm-tags']) assert.strictEqual(jobs[name].env.NODE_AUTH_TOKEN, undefined, name);
		});

		it('tags through trusted publishing only with an npm that exchanges OIDC for dist-tag, checked before publishing', () => {
			const checks = (job) => job.steps.findIndex((step) => step.run === '.github/scripts/release-npm.sh check-npm');
			const firstPromote = jobs['npm-tags'].steps.findIndex((step) => /release-npm\.sh promote/.test(step.run ?? ''));
			assert.ok(checks(jobs['npm-tags']) >= 0 && checks(jobs['npm-tags']) < firstPromote);
			assert.ok(checks(jobs.verify) >= 0);
			assert.ok(jobs.npm.needs.includes('verify'));
			for (const [npmVersion, supported] of [
				['11.20.0', false],
				['11.21.0', true],
				['11.21.3', true],
				['12.1.0', false],
				['12.2.0', true],
				['13.0.0', true],
				['12.2.0-pre.0', false],
				['12.2', false],
				['', false],
			]) {
				stub('npm', `#!/bin/sh\necho ${npmVersion}\n`);
				const result = run('release-npm.sh', ['check-npm']);
				assert.strictEqual(result.status === 0, supported, `npm ${npmVersion}: ${result.stdout}${result.stderr}`);
			}
		});

		it('gives every promotion one registry-wait deadline from the start of npm-tags, inside its timeout', () => {
			const steps = jobs['npm-tags'].steps;
			const start = steps.find((step) => step.name === 'Give the registry 30 minutes to serve this release');
			assert.ok(steps.indexOf(start) < steps.findIndex((step) => /release-npm\.sh promote/.test(step.run ?? '')));
			const env = join(dir, 'github-env');
			writeFileSync(env, '');
			const before = Math.floor(Date.now() / 1000);
			const result = spawnSync('bash', ['-e', '-c', start.run], {
				env: { ...process.env, GITHUB_ENV: env },
				encoding: 'utf8',
			});
			assert.strictEqual(result.status, 0, result.stderr);
			const [, deadline] = readFileSync(env, 'utf8').match(/^RELEASE_NPM_SERVE_DEADLINE=(\d+)$/m);
			const wait = Number(deadline) - before;
			assert.ok(wait >= 1800 && wait <= 1802, `${wait}`);
			// After the deadline, each of the seven platform packages and three main ones can still take a capped
			// read to find its version, a full read-back overrun by one capped read, and a minute for its other
			// reads and writes; the last can instead spend its three reads failing.
			const script = readFileSync(join(scripts, 'release-npm.sh'), 'utf8');
			const readBack = Number(script.match(/RELEASE_NPM_READBACK_SECONDS:-(\d+)\}/)[1]);
			const [, fetchTimeout, retries] = script.match(/--fetch-timeout=(\d+) --fetch-retries=(\d+)/).map(Number);
			const read = ((retries + 1) * fetchTimeout) / 1000 + 10;
			const budget = wait + 10 * (read + readBack + read + 60) + 3 * read;
			assert.ok(jobs['npm-tags']['timeout-minutes'] * 60 >= budget, `${budget} s`);
		});

		it('keeps each image variant to its own digests', () => {
			const artifact = (template, leg) =>
				template
					.replace(/\$\{\{ matrix\.(\w+) \}\}/g, (_, key) => leg[key])
					.replace(
						/\$\{\{ matrix\.platform == 'linux\/amd64' && 'amd64' \|\| 'arm64' \}\}/,
						leg.platform === 'linux/amd64' ? 'amd64' : 'arm64'
					);
			const upload = (job) => job.steps.find((step) => step.uses?.startsWith('actions/upload-artifact')).with.name;
			const proNames = [
				...jobs['pro-image'].strategy.matrix.include.map((leg) => artifact(upload(jobs['pro-image']), leg)),
				...jobs['pc-image'].strategy.matrix.include.map((leg) => artifact(upload(jobs['pc-image']), leg)),
			];
			const names = ['digest-harper-amd64', 'digest-harper-arm64', ...proNames];
			assert.strictEqual(new Set(names).size, names.length);
			const download = (job) => job.steps.find((step) => step.uses?.startsWith('actions/download-artifact')).with;
			const core = names.filter((name) => globMatches(name, download(jobs['core-image-tags']).pattern));
			assert.deepStrictEqual(core, ['digest-harper-amd64', 'digest-harper-arm64']);

			// Run the Pro tag job's sorting step over every artifact its pattern downloads, one file per artifact.
			const job = jobs['pro-image-tags'];
			const temp = join(dir, 'runner');
			for (const name of names.filter((candidate) => globMatches(candidate, download(job).pattern))) {
				mkdirSync(join(temp, 'artifacts', name), { recursive: true });
				writeFileSync(join(temp, 'artifacts', name, name), '');
			}
			const step = job.steps.find((candidate) => candidate.id === 'variants');
			const consumed = [];
			for (const leg of job.strategy.matrix.include) {
				const output = join(dir, `variants-${leg.set}`);
				writeFileSync(output, '');
				const result = spawnSync('bash', ['-e', '-c', step.run], {
					cwd: ROOT,
					env: {
						...process.env,
						RUNNER_TEMP: temp,
						GITHUB_OUTPUT: output,
						SET: leg.set,
						FILE: leg.file,
						NODES: leg.nodes,
						PLATFORMS: `${leg.platforms}`,
						PC_BUILD: 'success',
					},
					encoding: 'utf8',
				});
				assert.strictEqual(result.status, 0, result.stderr);
				const variants = readFileSync(output, 'utf8').trim().slice('list='.length).split(' ');
				for (const variant of variants) {
					const fields = Object.fromEntries(variant.split(',').map((field) => field.split('=')));
					const digests = existsSync(fields.digests) ? readdirSync(fields.digests) : [];
					assert.strictEqual(digests.length, Number(fields.platforms), `${leg.image} ${variant}: ${digests}`);
					consumed.push(...digests);
				}
				if (leg.set === 'standard') {
					assert.ok(
						variants.some((variant) => variant.startsWith('suffix=-pc,')),
						variants.join(' ')
					);
					assert.ok(
						variants.some((variant) => variant.startsWith('suffix=-node26,plain=true,')),
						variants.join(' ')
					);
				}
			}
			// Every Pro image built is tagged exactly once.
			assert.deepStrictEqual(consumed.sort(), proNames.sort());
			const smoke = parse(readFileSync(join(ROOT, '.github/workflows/docker-smoke.yml'), 'utf8'));
			assert.match(smoke.jobs.smoke.steps.find((step) => step.name === 'Upload digest').with.name, /^digest-harper-/);
		});

		it('leaves no trace of the workflows it replaces', () => {
			const replaced = [
				'create-release.yaml',
				'publish-npm.yaml',
				'publish-docker.yaml',
				'notify-release-published.yaml',
				'check-release-layout.yml',
			];
			for (const file of replaced) assert.ok(!existsSync(join(ROOT, '.github/workflows', file)), file);
			assert.ok(!existsSync(join(ROOT, 'pro/.github')));
			// The merge-pro generator names harper-pro's own workflow files, which it parks for its v5.4 run.
			const references = spawnSync(
				'git',
				[
					'grep',
					'-l',
					'-e',
					'pro/.github',
					'-e',
					'check-release-layout',
					'--',
					'.',
					':!build-tools/merge-pro',
					':!unitTests/github/release.test.mjs',
				],
				{ cwd: ROOT, encoding: 'utf8' }
			);
			assert.strictEqual(references.status, 1, `still referenced by: ${references.stdout}`);
		});
	});
});
