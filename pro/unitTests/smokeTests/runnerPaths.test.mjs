/**
 * SMOKE_COMPONENTS_ROOT points at an empty directory, so each suite stops in its `before` hook on
 * the missing checkout, before any cluster starts. That error shows the suite file was loaded.
 */

import assert from 'node:assert';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMPONENT_NAMES, COMPONENTS } from '../../smokeTests/manifest.mjs';

const proRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoRoot = dirname(proRoot);

const RUNNERS = [
	{ kind: 'smoke', script: join(proRoot, 'smokeTests', 'run-smoke.mjs') },
	{ kind: 'stress', script: join(proRoot, 'stressTests', 'run-stress.mjs') },
];

const WORKING_DIRECTORIES = [
	['the repository root', repoRoot],
	['pro/', proRoot],
	['an unrelated directory', tmpdir()],
];

function suiteFile({ kind, script }, component) {
	return join(dirname(script), 'components', `${component}.${kind}.mjs`);
}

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
	return [...new Set([...output.matchAll(/Component directory not found: (.+)$/gm)].map((match) => match[1]))].sort();
}

function checkout(componentsRoot, component) {
	return join(componentsRoot, COMPONENTS[component].dir);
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

	for (const runner of RUNNERS) {
		const { kind, script } = runner;
		const withSuite = COMPONENT_NAMES.filter((name) => existsSync(suiteFile(runner, name)));
		const withoutSuite = COMPONENT_NAMES.find((name) => !existsSync(suiteFile(runner, name)));

		describe(`${kind} runner`, function () {
			for (const [label, cwd] of WORKING_DIRECTORIES) {
				it(`runs the one named component's suite from ${label}`, async function () {
					const { code, signal, output } = await runRunner(
						script,
						cwd,
						[`--component=${withSuite[0]}`],
						componentsRoot
					);
					assert.strictEqual(signal, null, output);
					assert.strictEqual(code, 1, output);
					assert.ok(!output.includes('Could not find'), output);
					assert.deepStrictEqual(missingCheckouts(output), [checkout(componentsRoot, withSuite[0])], output);
				});

				it(`runs every suite when no component is named, from ${label}`, async function () {
					const { code, signal, output } = await runRunner(script, cwd, [], componentsRoot);
					assert.strictEqual(signal, null, output);
					assert.strictEqual(code, 1, output);
					assert.ok(!output.includes('Could not find'), output);
					assert.deepStrictEqual(
						missingCheckouts(output),
						withSuite.map((name) => checkout(componentsRoot, name)).sort(),
						output
					);
				});
			}

			it('rejects a manifest component that has no suite, naming the missing file', async function () {
				if (!withoutSuite) this.skip();
				const { code, signal, output } = await runRunner(
					script,
					repoRoot,
					[`--component=${withoutSuite}`],
					componentsRoot
				);
				assert.strictEqual(signal, null, output);
				assert.strictEqual(code, 2, output);
				assert.match(output, new RegExp(`No ${kind} suite for component "${withoutSuite}"`), output);
			});
		});
	}
});
