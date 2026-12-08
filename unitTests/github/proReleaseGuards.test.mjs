import assert from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('../../.github/scripts/check-pro-backport.sh', import.meta.url));

describe('Pro backport guard', function () {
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
});
