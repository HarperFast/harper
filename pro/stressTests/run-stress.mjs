/**
 * Stress-test runner. Runs the components/*.stress.mjs suites beside this file serially, from any working directory.
 * Heavy: ~6 min per k6 component, up to 10 min for acl-connect. Use test:smoke for nightly.
 *
 * Usage:
 *   node pro/stressTests/run-stress.mjs
 *   node pro/stressTests/run-stress.mjs --component=redirector
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { parseArgs } from 'node:util';
import { COMPONENT_NAMES } from '../smokeTests/manifest.mjs';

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
	const file = join(componentsDir, `${component}.stress.mjs`);
	if (!existsSync(file)) {
		console.error(`No stress suite for component "${component}": ${file} not found`);
		process.exit(2);
	}
	files = [file];
} else {
	files = readdirSync(componentsDir)
		.filter((name) => name.endsWith('.stress.mjs'))
		.sort()
		.map((name) => join(componentsDir, name));
	if (files.length === 0) {
		console.error(`No *.stress.mjs suites in ${componentsDir}`);
		process.exit(2);
	}
}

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
