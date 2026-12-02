import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'release-flow-'));
});
afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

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
	describe('release-plan.sh', function () {
		let repo;
		function git(...args) {
			return execFileSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 10_000 }).trim();
		}

		// A checkout at version 1.2.0, with pro/ unless coreOnly.
		function checkout({ coreOnly = false, proVersion } = {}) {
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
					version: '1.2.0',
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
			git('commit', '-qm', 'Release v1.2.0');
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
				'line': '1.2',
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
const pkg = (name) => registry.packages[name] ?? process.exit((console.error('npm error code E404'), 1));
if (registry.fail === args[0] + ' ' + args.at(-1) || registry.fail === args[0]) {
	console.error('npm error code E500');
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
	const [spec, field] = [args[1], args[2]];
	const at = spec.lastIndexOf('@');
	if (field === 'dist.integrity') console.log(pkg(spec.slice(0, at)).versions[spec.slice(at + 1)]);
	else if (field === 'versions') console.log(JSON.stringify(Object.keys(pkg(spec).versions)));
	else if (field === 'dist-tags') console.log(JSON.stringify(pkg(spec).tags));
} else if (args[0] === 'publish') {
	const archive = args[1];
	const tag = args.find((arg) => arg.startsWith('--tag=')).slice(6);
	const { name, version } = registry.archives[archive];
	if (registry.publishFails === 'before') process.exit(1);
	const integrity = 'sha512-' + createHash('sha512').update(fs.readFileSync(archive)).digest('base64');
	registry.packages[name].versions[version] = integrity;
	registry.packages[name].tags[tag] = version;
	save();
	if (registry.publishFails === 'after') process.exit(1);
} else if (args[0] === 'dist-tag' && args[1] === 'add') {
	const at = args[2].lastIndexOf('@');
	pkg(args[2].slice(0, at)).tags[args[3]] = registry.racingWriter ?? args[2].slice(at + 1);
	save();
} else if (args[0] === 'dist-tag' && args[1] === 'rm') {
	delete pkg(args[2]).tags[args[3]];
	save();
}
`
			);
			stub('npx', `#!/bin/sh\nshift 2\nexec "${semver}" "$@"\n`);
		}
		const current = () => JSON.parse(readFileSync(state, 'utf8')).packages;
		const calls = () => (existsSync(`${state}.log`) ? readFileSync(`${state}.log`, 'utf8') : '');

		// A registry holds at least the versions its tags name.
		const published = (tags, more = []) =>
			Object.fromEntries([...Object.values(tags), ...more].map((version) => [version, 'sha512-other']));

		function distTag(tags, version, more) {
			registry({ harper: { versions: published(tags, more), tags } });
			const result = run('release-npm.sh', ['dist-tag', 'harper', version]);
			assert.strictEqual(result.status, 0, result.stderr);
			return result.stdout.trim();
		}

		it('never moves latest with a prerelease, and moves no tag backwards', () => {
			const cases = [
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
			for (const [tags, version, expected, more] of cases) {
				assert.strictEqual(distTag(tags, version, more), expected, `${version} over ${JSON.stringify(tags)}`);
			}
		});

		it('fails rather than read an unreadable registry as an empty one', () => {
			registry({ harper: { versions: {}, tags: { latest: '5.5.0' } } }, { fail: 'view' });
			const result = run('release-npm.sh', ['dist-tag', 'harper', '5.4.9']);
			assert.notStrictEqual(result.status, 0);
			assert.strictEqual(result.stdout.trim(), '');
			const publish = run('release-npm.sh', ['publish', 'harper', '5.4.9', join(dir, 'missing.tgz')]);
			assert.notStrictEqual(publish.status, 0);
			assert.doesNotMatch(calls(), /^publish/m);
		});

		describe('publish', function () {
			let archive;
			beforeEach(() => {
				archive = join(dir, 'harper-5.5.0.tgz');
				writeFileSync(archive, 'the checked archive');
			});
			const integrity = () => `sha512-${createHash('sha512').update(readFileSync(archive)).digest('base64')}`;
			const publish = (extra) => {
				registry(
					{ harper: { versions: { '5.4.3': 'sha512-old' }, tags: { latest: '5.4.3' } } },
					{
						archives: { [archive]: { name: 'harper', version: '5.5.0' } },
						...extra,
					}
				);
				return run('release-npm.sh', ['publish', 'harper', '5.5.0', archive]);
			};

			it('publishes an absent version under the tag it chose', () => {
				const result = publish();
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.outputs.tag, 'latest');
				assert.deepStrictEqual(current().harper, {
					versions: { '5.4.3': 'sha512-old', '5.5.0': integrity() },
					tags: { latest: '5.5.0' },
				});
			});

			it('publishes under the throwaway tag, then points the tag it chose from a fresh read', () => {
				assert.strictEqual(publish().status, 0);
				assert.deepStrictEqual(
					calls()
						.split('\n')
						.filter((call) => /^(publish|dist-tag)/.test(call)),
					[
						`publish ${archive} --access=public --tag=tmp-publish-5.5.0`,
						'dist-tag add harper@5.5.0 latest',
						'dist-tag rm harper tmp-publish-5.5.0',
					]
				);
			});

			it('on a re-run, skips the version it already published and still settles the tag', () => {
				assert.strictEqual(publish().status, 0);
				// The previous attempt published, then died before moving the tag.
				const registryState = JSON.parse(readFileSync(state, 'utf8'));
				registryState.packages.harper.tags.latest = '5.4.3';
				writeFileSync(state, JSON.stringify(registryState));
				writeFileSync(`${state}.log`, '');
				const rerun = run('release-npm.sh', ['publish', 'harper', '5.5.0', archive]);
				assert.strictEqual(rerun.status, 0, rerun.stderr);
				assert.doesNotMatch(calls(), /^publish/m);
				assert.match(calls(), /^dist-tag add harper@5\.5\.0 latest$/m);
				assert.strictEqual(current().harper.tags.latest, '5.5.0');
			});

			it('refuses a version the registry holds with other contents, publishing nothing', () => {
				registry(
					{ harper: { versions: { '5.5.0': 'sha512-other' }, tags: { latest: '5.5.0' } } },
					{ archives: { [archive]: { name: 'harper', version: '5.5.0' } } }
				);
				const result = run('release-npm.sh', ['publish', 'harper', '5.5.0', archive]);
				assert.strictEqual(result.status, 1);
				assert.match(result.stderr, /already on the registry with other contents/);
				assert.doesNotMatch(calls(), /^publish/m);
			});

			it('counts a publish that reported failure but committed as published, and fails one that did not', () => {
				const committed = publish({ publishFails: 'after' });
				assert.strictEqual(committed.status, 0, committed.stderr);
				assert.match(committed.stdout, /on the registry despite the reported failure/);
				const failed = publish({ publishFails: 'before' });
				assert.strictEqual(failed.status, 1);
				assert.match(failed.stderr, /npm publish of harper@5\.5\.0 failed/);
			});

			it('publishes an older release under a throwaway tag and removes it, including one a dead run left', () => {
				registry(
					{
						harper: { versions: { '5.5.1': 'sha512-new' }, tags: { 'latest': '5.5.1', 'tmp-publish-5.5.0': '5.5.1' } },
					},
					{ archives: { [archive]: { name: 'harper', version: '5.5.0' } } }
				);
				const result = run('release-npm.sh', ['publish', 'harper', '5.5.0', archive]);
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.outputs.tag, 'no moving tag');
				assert.deepStrictEqual(current().harper.tags, { latest: '5.5.1' });
				assert.strictEqual(current().harper.versions['5.5.0'], integrity());
			});

			it('leaves the tag to a newer release that moved it between this run’s choice and its write', () => {
				// Reads: the throwaway-tag check, the selection, then the read just before the write.
				const result = publish({ race: { onRead: 3, tag: 'latest', version: '5.5.2' } });
				assert.strictEqual(result.status, 0, result.stderr);
				assert.strictEqual(result.outputs.tag, 'no moving tag');
				assert.strictEqual(current().harper.tags.latest, '5.5.2');
				assert.doesNotMatch(calls(), /^dist-tag add/m);
			});

			it('fails when another writer moves the tag back right after this run set it', () => {
				registry(
					{ harper: { versions: { '5.4.3': 'sha512-old', '5.5.0': integrity() }, tags: { latest: '5.4.3' } } },
					{ racingWriter: '5.4.3' }
				);
				const result = run('release-npm.sh', ['publish', 'harper', '5.5.0', archive]);
				assert.strictEqual(result.status, 1);
				assert.match(result.stderr, /dist-tag latest of harper is at 5\.4\.3 after this run set it to 5\.5\.0/);
			});

			it('preflight fails on conflicting contents, and only warns in a dry run', () => {
				registry({ harper: { versions: { '5.5.0': 'sha512-other' }, tags: { latest: '5.5.0' } } });
				const live = run('release-npm.sh', ['preflight', 'harper', '5.5.0', archive]);
				assert.strictEqual(live.status, 1);
				const dryRun = run('release-npm.sh', ['preflight', 'harper', '5.5.0', archive], { env: { DRY_RUN: 'true' } });
				assert.strictEqual(dryRun.status, 0, dryRun.stderr);
				assert.match(dryRun.stdout, /::warning::harper@5\.5\.0 is already on the registry/);
				assert.deepStrictEqual(calls().match(/^(publish|dist-tag)/gm), null);
			});
		});

		it('moves floating image tags only as far as harper moves on npm', () => {
			// Images are tagged after npm has published the version.
			const aliases = (tags, version, more = []) => {
				registry({ harper: { versions: published(tags, [version, ...more]), tags } });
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
		});
	});

	describe('release-image-tags.sh', function () {
		const metadata = (tags) => JSON.stringify({ tags: tags.map((tag) => `harperfast/harper-pro:${tag}`) });
		// docker answers inspect from DOCKER_EXISTING ("ref=index ..."), then from what create has written.
		beforeEach(() => {
			const created = join(dir, 'created');
			writeFileSync(created, '');
			stub(
				'docker',
				`#!/bin/bash
echo "$*" >> "${join(dir, 'docker.log')}"
ref=\${@: -1}
if [ "$3" = inspect ]; then
	for entry in $DOCKER_EXISTING; do
		if [ "\${entry%%=*}" = "$ref" ]; then echo "\${entry#*=}"; exit 0; fi
	done
	if grep -qxF "$ref" "${created}"; then echo created; exit 0; fi
	if [ -n "$DOCKER_ERROR" ]; then echo "ERROR: $DOCKER_ERROR"; exit 1; fi
	echo "ERROR: docker.io/$ref: not found"; exit 1
fi
if [ "$3" = create ]; then
	while [ $# -gt 0 ]; do
		if [ "$1" = -t ]; then echo "$2" >> "${created}"; shift; fi
		shift
	done
fi
`
			);
			mkdirSync(join(dir, 'digests'));
		});
		const creates = () =>
			readFileSync(join(dir, 'docker.log'), 'utf8')
				.split('\n')
				.filter((line) => line.includes(' create '));
		const tag = ({ tags = ['5.5.0', '5.5', 'latest'], exact = ['5.5.0'], platforms = '2', env = {} } = {}) =>
			run('release-image-tags.sh', ['harperfast/harper-pro', join(dir, 'digests'), platforms, ...exact], {
				env: { DOCKER_METADATA_OUTPUT_JSON: metadata(tags), ...env },
			});

		it('tags this run’s digests when the version is new, requiring every platform', () => {
			writeFileSync(join(dir, 'digests', 'aaa'), '');
			const short = tag();
			assert.strictEqual(short.status, 1);
			assert.match(short.stderr, /holds 1 platform images for harperfast\/harper-pro, expected 2/);
			writeFileSync(join(dir, 'digests', 'bbb'), '');
			const result = tag();
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(creates(), [
				'buildx imagetools create -t harperfast/harper-pro:5.5.0 -t harperfast/harper-pro:5.5 -t harperfast/harper-pro:latest harperfast/harper-pro@sha256:aaa harperfast/harper-pro@sha256:bbb',
			]);
		});

		it('never moves an existing version tag: re-points the others at it and ignores this run’s digests', () => {
			writeFileSync(join(dir, 'digests', 'rebuilt'), '');
			const result = tag({ platforms: '1', env: { DOCKER_EXISTING: 'harperfast/harper-pro:5.5.0=index-a' } });
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(creates(), [
				'buildx imagetools create -t harperfast/harper-pro:5.5 -t harperfast/harper-pro:latest harperfast/harper-pro:5.5.0',
			]);
		});

		it('treats every exact tag of a default-Node leg as immutable, and stops when two disagree', () => {
			const legTags = ['5.5.0-node26', '5.5-node26', '5.5.0', '5.5', 'latest'];
			const partial = tag({
				tags: legTags,
				exact: ['5.5.0-node26', '5.5.0'],
				env: { DOCKER_EXISTING: 'harperfast/harper-pro:5.5.0=index-a' },
			});
			assert.strictEqual(partial.status, 0, partial.stderr);
			assert.deepStrictEqual(creates(), [
				'buildx imagetools create -t harperfast/harper-pro:5.5.0-node26 -t harperfast/harper-pro:5.5-node26 -t harperfast/harper-pro:5.5 -t harperfast/harper-pro:latest harperfast/harper-pro:5.5.0',
			]);
			const split = tag({
				tags: legTags,
				exact: ['5.5.0-node26', '5.5.0'],
				env: { DOCKER_EXISTING: 'harperfast/harper-pro:5.5.0-node26=index-a harperfast/harper-pro:5.5.0=index-b' },
			});
			assert.strictEqual(split.status, 1);
			assert.match(split.stderr, /5\.5\.0-node26 and harperfast\/harper-pro:5\.5\.0 already name different images/);
		});

		it('stops when it cannot tell whether the version exists', () => {
			const result = tag({ env: { DOCKER_ERROR: 'unauthorized: authentication required' } });
			assert.strictEqual(result.status, 1);
			assert.match(result.stderr, /could not tell whether harperfast\/harper-pro:5\.5\.0 exists/);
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
		const usesSecret = (value) => JSON.stringify(value).includes('secrets.');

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
				'core-image-tags',
				'pro-image-tags',
				'pc-image-tags',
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
			assert.match(jobs.npm.steps.find((step) => step.id === 'pro').if, /HAS_PRO == 'true'/);
			for (const publisher of ['npm', 'core-image', 'pro-image', 'pc-image']) {
				assert.ok([jobs[publisher].needs].flat().includes('verify'), publisher);
				assert.match(jobs[publisher].if, /needs\.verify\.result == 'success'/, publisher);
			}
		});

		it('tags images only after npm has published, since floating image tags follow the npm dist-tag', () => {
			for (const tagger of ['core-image-tags', 'pro-image-tags', 'pc-image-tags']) {
				assert.ok(jobs[tagger].needs.includes('npm'), tagger);
				assert.match(jobs[tagger].if, /needs\.npm\.result == 'success'/, tagger);
			}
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

		it('reports an image build that failed before its tag job, and names no throwaway npm tag', () => {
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
					NPM: 'success',
					NPM_HARPER: 'latest',
					NPM_ALIAS: 'latest',
					NPM_PRO: 'no moving tag',
					CORE_BUILD: 'failure',
					CORE_IMAGE: 'skipped',
					PRO_BUILD: 'success',
					PRO_IMAGES: 'success',
					PC_BUILD: 'skipped',
					PC_IMAGE: 'skipped',
					CERTIFY: 'skipped',
					RUN: 'https://example.invalid/run',
				},
				encoding: 'utf8',
			});
			assert.strictEqual(result.status, 0, result.stderr);
			const payload = JSON.parse(readFileSync(output, 'utf8').trim().slice('payload='.length));
			assert.strictEqual(payload.text, 'Harper v5.5.0 release failed');
			const lines = payload.blocks[1].elements.map((element) => element.text);
			assert.ok(lines.includes(':x: Docker Hub: harperfast/harper'), lines.join('\n'));
			assert.ok(lines.some((line) => line.includes('@harperfast/harper-pro@5.5.0 (no moving tag)')));
		});

		it('leaves a complete draft as it is, and replaces an incomplete one whole', () => {
			const step = jobs.draft.steps.find((candidate) => candidate.run);
			const packages = join(dir, 'release/release-packages');
			mkdirSync(packages, { recursive: true });
			for (const asset of ['harper-5.5.0.tgz', 'harperfast-harper-5.5.0.tgz', 'release-manifest.json']) {
				writeFileSync(join(packages, asset), '');
			}
			writeFileSync(join(dir, 'release/release-notes.md'), '');
			stub(
				'gh',
				`#!/bin/sh
echo "$*" >> "${join(dir, 'gh.log')}"
case "$*" in
	*isDraft*) echo true ;;
	*assets*) printf '%s\\n' $DRAFT_ASSETS ;;
esac
`
			);
			const draft = (assets) => {
				rmSync(join(dir, 'gh.log'), { force: true });
				const result = spawnSync('bash', ['-e', '-c', step.run], {
					cwd: dir,
					env: {
						...process.env,
						PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`,
						RUNNER_TEMP: dir,
						TAG: 'v5.5.0',
						PRERELEASE: 'false',
						DRAFT_ASSETS: assets,
					},
					encoding: 'utf8',
				});
				assert.strictEqual(result.status, 0, result.stderr);
				return readFileSync(join(dir, 'gh.log'), 'utf8');
			};
			assert.doesNotMatch(draft('harper-5.5.0.tgz harperfast-harper-5.5.0.tgz release-manifest.json'), /upload/);
			assert.doesNotMatch(
				draft('sbom.json harper-5.5.0.tgz harperfast-harper-5.5.0.tgz release-manifest.json'),
				/upload/
			);
			assert.match(
				draft('harper-5.5.0.tgz'),
				/^release upload v5\.5\.0 --clobber release\/release-packages\/harper-5\.5\.0\.tgz release\/release-packages\/harperfast-harper-5\.5\.0\.tgz release\/release-packages\/release-manifest\.json$/m
			);
		});

		it('grants each job only the token scopes it uses', () => {
			assert.deepStrictEqual(release.permissions, {});
			for (const [name, job] of Object.entries(jobs)) {
				assert.ok(job.permissions, `${name} states no permissions`);
				const expected =
					name === 'draft'
						? { contents: 'write' }
						: ['announce', 'report', 'certify-openshift'].includes(name)
							? {}
							: { contents: 'read' };
				assert.deepStrictEqual(job.permissions, expected, name);
			}
		});

		it('keeps each image set to its own digests', () => {
			const artifact = (template, leg) =>
				template
					.replace(/\$\{\{ matrix\.(\w+) \}\}/g, (_, key) => leg[key])
					.replace(
						/\$\{\{ matrix\.platform == 'linux\/amd64' && 'amd64' \|\| 'arm64' \}\}/,
						leg.platform === 'linux/amd64' ? 'amd64' : 'arm64'
					);
			const upload = (job) => job.steps.find((step) => step.uses?.startsWith('actions/upload-artifact')).with.name;
			const names = [
				'digest-harper-amd64',
				'digest-harper-arm64',
				...jobs['pro-image'].strategy.matrix.include.map((leg) => artifact(upload(jobs['pro-image']), leg)),
				...jobs['pc-image'].strategy.matrix.include.map((leg) => artifact(upload(jobs['pc-image']), leg)),
			];
			assert.strictEqual(new Set(names).size, names.length);
			const download = (job) =>
				job.steps.find((step) => step.uses?.startsWith('actions/download-artifact')).with.pattern;
			const legs = [
				[{}, download(jobs['core-image-tags']), 2],
				[{}, download(jobs['pc-image-tags']), 2],
				...jobs['pro-image-tags'].strategy.matrix.include.map((leg) => [
					leg,
					download(jobs['pro-image-tags']),
					leg.platforms,
				]),
			];
			for (const [leg, pattern, platforms] of legs) {
				const matched = names.filter((name) => globMatches(name, artifact(pattern, leg)));
				assert.strictEqual(matched.length, platforms, `${artifact(pattern, leg)} matches ${matched.join(', ')}`);
			}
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
