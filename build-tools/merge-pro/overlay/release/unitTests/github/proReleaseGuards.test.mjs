import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const workflow = (name) => parse(readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8'));
const guard = fileURLToPath(new URL('../../.github/scripts/check-pro-backport.sh', import.meta.url));

describe('temporary Pro release guards', function () {
	let dir, core, merged, dropped;

	function git(...args) {
		return execFileSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 10_000 }).trim();
	}

	function bash(args, env = {}) {
		return spawnSync('bash', args, { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 10_000 });
	}

	before(function () {
		dir = mkdtempSync(join(tmpdir(), 'pro-release-'));
		git('init', '-q');
		git('config', 'user.name', 'Release fixture');
		git('config', 'user.email', 'release@example.invalid');
		writeFileSync(join(dir, 'core.txt'), 'core');
		git('add', '.');
		git('commit', '-qm', 'Core only');
		core = git('rev-parse', 'HEAD');
		git('update-ref', 'refs/remotes/origin/v5.4', core);
		mkdirSync(join(dir, 'pro'));
		writeFileSync(join(dir, 'pro/a file'), 'pro');
		git('add', '.');
		git('commit', '-qm', 'Add Pro');
		merged = git('rev-parse', 'HEAD');
		git('update-ref', 'refs/remotes/origin/v5.5', merged);
		git('tag', '-a', 'v5.5.0', '-m', 'Annotated release', merged);
		git('rm', '-qr', 'pro');
		git('commit', '-qm', 'Drop Pro');
		dropped = git('rev-parse', 'HEAD');
	});

	after(() => {
		if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	});

	it('reports selected Pro files even when the picked commits cancel out', () => {
		const run = bash([guard, 'v5.4', `${merged} ${dropped}`, core, dropped]);
		assert.equal(run.status, 1, run.stderr);
		assert.match(run.stderr, /matching v5\.4 branch in HarperFast\/harper-pro/);
		assert.match(run.stderr, /pro\/a file/);
		for (const [release, picks] of [
			['v5.5', merged],
			['v5.4', core],
		]) {
			const allowed = bash([guard, release, picks]);
			assert.equal(allowed.status, 0, allowed.stderr);
		}
	});

	it('checks the actual release tree, including an existing manual tag', () => {
		const steps = workflow('check-release-layout.yml').jobs.check.steps;
		const script = steps.find((step) => step.run).run;
		assert.equal(steps[0].with.ref, '${{ inputs.ref }}');
		git('checkout', '-q', core);
		const coreOnly = bash(['-c', script], { EXISTING_TAG: 'v5.4.1' });
		assert.equal(coreOnly.status, 0, coreOnly.stderr);
		const tag = bash(['-c', script], { EXISTING_TAG: 'v5.5.0' });
		assert.equal(tag.status, 1);
		assert.match(tag.stdout, /joint Harper and Harper Pro release workflow/);
		git('checkout', '-q', merged);
		const branch = bash(['-c', script], { EXISTING_TAG: '' });
		assert.equal(branch.status, 1);
		assert.match(branch.stdout, /contains pro\//);
	});

	it('requires the guard for each independent release publisher', () => {
		for (const [file, publishers] of [
			['create-release.yaml', ['create-release']],
			['publish-npm.yaml', ['publish-harper-npm-package', 'publish-harperfast-npm-package']],
			['publish-docker.yaml', ['build']],
			['notify-release-published.yaml', ['notify-slack']],
		]) {
			const { jobs } = workflow(file);
			assert.equal(jobs['check-release-layout'].uses, './.github/workflows/check-release-layout.yml');
			for (const job of publishers) assert.equal(jobs[job].needs, 'check-release-layout');
		}
		assert.match(workflow('publish-npm.yaml').jobs['check-release-layout'].with.ref, /refs\/tags.*inputs\.tag_name/);
	});
});
