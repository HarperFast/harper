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
// A dotted or quoted name, or a constant (`process.env[PROCESS_NAME_ENV_PROP]`) resolved through NAME_CONSTANT.
const ENV_READ =
	/process\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*\]|\[\s*([A-Z][A-Z0-9_]*)\s*\])/g;
const NAME_CONSTANT = /\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g;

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
		const files = SOURCE_DIRECTORIES.flatMap((directory) => [...sourceFiles(join(REPOSITORY, directory))]).map(
			(file) => ({ file, text: readFileSync(file, 'utf8') })
		);
		const constants = new Map();
		for (const { text } of files) {
			for (const [, constant, value] of text.matchAll(NAME_CONSTANT)) {
				if (!constants.has(constant)) constants.set(constant, new Set());
				constants.get(constant).add(value);
			}
		}
		const unreserved = [];
		for (const { file, text } of files) {
			for (const line of text.split('\n')) {
				const code = line.trimStart();
				if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) continue;
				for (const [, dotted, quoted, constant] of code.matchAll(ENV_READ)) {
					const names = constant ? constants.get(constant) : [dotted ?? quoted];
					if (!names)
						unreserved.push(`${constant}, a constant this test cannot resolve (${relative(REPOSITORY, file)})`);
					for (const name of names ?? []) {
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

	it('reserves the names the AWS SDK reads for its endpoints and credentials', () => {
		for (const name of ['AWS_ENDPOINT_URL_BEDROCK_RUNTIME', 'AWS_PROFILE', 'AWS_CONTAINER_CREDENTIALS_FULL_URI']) {
			assert.ok(reservedEnvNameReader(name), name);
		}
	});

	it('reserves the variables native-module builds read, per-toolset variants included', () => {
		for (const name of [
			'CFLAGS',
			'CC_target',
			'CC.target',
			'CFLAGS.host',
			'LINK',
			'LINK_target',
			'MAKEFILES',
			'GNUMAKEFLAGS',
		]) {
			assert.ok(reservedEnvNameReader(name), name);
		}
	});

	it('leaves an application-owned name alone', () => {
		for (const name of ['APP_DB_PASSWORD', 'STRIPE_KEY', 'OPENAI_API_KEY', 'MY.SERVICE-TOKEN']) {
			assert.strictEqual(reservedEnvNameReader(name), undefined, name);
		}
	});
});
