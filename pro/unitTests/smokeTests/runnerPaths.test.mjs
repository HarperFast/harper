/**
 * The smoke and stress runners must find their suites whatever the caller's working directory is
 * (harper#4700 moved them under pro/ and left cwd-relative globs behind). Driving the real CLIs is
 * the only way to see that. SMOKE_COMPONENTS_ROOT points at an empty directory, so each suite stops
 * in its `before` hook on the missing checkout, before any cluster starts; that error is how the
 * test knows the suite file was loaded and run.
 */

import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const proRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoRoot = dirname(proRoot);

const RUNNERS = [
	{ kind: 'smoke', script: join(proRoot, 'smokeTests', 'run-smoke.mjs') },
	{ kind: 'stress', script: join(proRoot, 'stressTests', 'run-stress.mjs') },
];

// The directory each manifest component is checked out into (smokeTests/manifest.mjs).
const CHECKOUT = { 'risk-query': 'risk-query', 'redirector': 'template-redirector' };

function runRunner(script, cwd, args, componentsRoot) {
	return new Promise((resolveResult, reject) => {
		const child = spawn(process.execPath, [script, ...args], {
			cwd,
			env: { ...process.env, SMOKE_COMPONENTS_ROOT: componentsRoot },
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let output = '';
		child.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
		child.stderr.setEncoding('utf8').on('data', (chunk) => (output += chunk));
		const forcedKill = setTimeout(() => child.kill('SIGKILL'), 30_000);
		child.once('error', (error) => {
			clearTimeout(forcedKill);
			reject(error);
		});
		child.once('close', (code, signal) => {
			clearTimeout(forcedKill);
			resolveResult({ code, signal, output });
		});
	});
}

function missingCheckouts(output) {
	return [...output.matchAll(/Component directory not found: (.+)$/gm)].map((match) => match[1]);
}

describe('smoke and stress runner suite discovery', function () {
	this.timeout(60_000);

	let componentsRoot;
	before(function () {
		componentsRoot = mkdtempSync(join(tmpdir(), 'runner-paths-'));
	});
	after(function () {
		rmSync(componentsRoot, { recursive: true, force: true });
	});

	for (const { kind, script } of RUNNERS) {
		describe(`${kind} runner`, function () {
			for (const [label, cwd] of [
				['the repository root', repoRoot],
				['pro/', proRoot],
				['an unrelated directory', tmpdir()],
			]) {
				it(`runs the one named component's suite from ${label}`, async function () {
					const { code, signal, output } = await runRunner(script, cwd, ['--component=risk-query'], componentsRoot);
					assert.strictEqual(signal, null, output);
					assert.strictEqual(code, 1, output);
					assert.ok(!output.includes('Could not find'), output);
					assert.deepStrictEqual(missingCheckouts(output), [join(componentsRoot, CHECKOUT['risk-query'])], output);
				});
			}

			it('runs every suite when no component is named', async function () {
				const { code, signal, output } = await runRunner(script, proRoot, [], componentsRoot);
				assert.strictEqual(signal, null, output);
				assert.strictEqual(code, 1, output);
				assert.ok(!output.includes('Could not find'), output);
				assert.deepStrictEqual(
					missingCheckouts(output).sort(),
					Object.values(CHECKOUT)
						.map((dir) => join(componentsRoot, dir))
						.sort(),
					output
				);
			});

			it('rejects a manifest component that has no suite, naming the missing file', async function () {
				const { code, signal, output } = await runRunner(script, repoRoot, ['--component=early-hints'], componentsRoot);
				assert.strictEqual(signal, null, output);
				assert.strictEqual(code, 2, output);
				assert.match(output, new RegExp(`No ${kind} suite for component "early-hints"`), output);
			});
		});
	}
});
