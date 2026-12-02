/**
 * Smoke-test runner. Runs the components/*.smoke.mjs suites beside this file serially, from any working directory.
 *
 * Usage:
 *   node pro/smokeTests/run-smoke.mjs
 *   node pro/smokeTests/run-smoke.mjs --component=redirector
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { parseArgs } from 'node:util';
import { COMPONENT_NAMES } from './manifest.mjs';

const { values } = parseArgs({
	options: { component: { type: 'string' } },
	allowPositionals: true,
});

// Absolute paths: globPatterns and relative `files` resolve against the caller's cwd, and run()'s
// `cwd` would also move the suites' own working directory.
const componentsDir = join(import.meta.dirname, 'components');
let files;
const component = values.component;
if (component && component !== 'all') {
	if (!COMPONENT_NAMES.includes(component)) {
		console.error(`Unknown component "${component}". Known: ${COMPONENT_NAMES.join(', ')}, all`);
		process.exit(2);
	}
	const file = join(componentsDir, `${component}.smoke.mjs`);
	if (!existsSync(file)) {
		console.error(`No smoke suite for component "${component}": ${file} not found`);
		process.exit(2);
	}
	files = [file];
} else {
	files = readdirSync(componentsDir)
		.filter((name) => name.endsWith('.smoke.mjs'))
		.sort()
		.map((name) => join(componentsDir, name));
	if (files.length === 0) {
		console.error(`No *.smoke.mjs suites in ${componentsDir}`);
		process.exit(2);
	}
}

// concurrency 1: each suite stands up its own cluster; loopback addresses and ports must not contend.
const stream = run({
	concurrency: 1,
	isolation: 'process',
	files,
});

stream.on('test:fail', () => {
	process.exitCode = 1;
});

const report = stream.compose(spec);
report.pipe(process.stdout);
report.on('end', () => {
	process.exit(process.exitCode || 0);
});
