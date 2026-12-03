'use strict';

const assert = require('node:assert');
const { readdirSync, readFileSync } = require('node:fs');
const { join, relative } = require('node:path');
const { reservedEnvNameReader } = require('#src/utility/reservedEnvNames');

const REPOSITORY = join(__dirname, '..', '..');
// The runtime source: what an installed Harper runs. Tests, tooling and dev scripts read variables a server never does.
const SOURCE_DIRECTORIES = [
	'bin',
	'components',
	'config',
	'dataLayer',
	'launchServiceScripts',
	'resources',
	'security',
	'server',
	'sqlTranslator',
	'upgrade',
	'utility',
	'validation',
	'pro',
];
const SKIPPED = new Set([
	'node_modules',
	'unitTests',
	'integrationTests',
	'benchmarks',
	'build-tools',
	'dev',
	'smokeTests',
]);
const ENV_READ = /process\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\])/g;

function* sourceFiles(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		if (SKIPPED.has(entry.name)) continue;
		const path = join(directory, entry.name);
		if (entry.isDirectory()) yield* sourceFiles(path);
		else if (/\.(?:ts|js|mjs|cjs)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) yield path;
	}
}

describe('reservedEnvNames', () => {
	it('reserves every environment variable Harper reads', () => {
		const unreserved = [];
		for (const directory of SOURCE_DIRECTORIES) {
			for (const file of sourceFiles(join(REPOSITORY, directory))) {
				for (const line of readFileSync(file, 'utf8').split('\n')) {
					const code = line.trimStart();
					if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) continue;
					for (const [, dotted, bracketed] of code.matchAll(ENV_READ)) {
						const name = dotted ?? bracketed;
						if (!reservedEnvNameReader(name)) unreserved.push(`${name} (${relative(REPOSITORY, file)})`);
					}
				}
			}
		}
		assert.deepStrictEqual(
			[...new Set(unreserved)],
			[],
			'a delegated role could set these as global secrets: add each to utility/reservedEnvNames.ts'
		);
	});

	it('matches without regard to case, as Windows and npm do', () => {
		assert.ok(reservedEnvNameReader('npm_config_registry'));
		assert.ok(reservedEnvNameReader('Path'));
		assert.ok(reservedEnvNameReader('threads_count'));
	});

	it('leaves an application-owned name alone', () => {
		for (const name of ['APP_DB_PASSWORD', 'STRIPE_KEY', 'OPENAI_API_KEY', 'MY.SERVICE-TOKEN']) {
			assert.strictEqual(reservedEnvNameReader(name), undefined, name);
		}
	});
});
