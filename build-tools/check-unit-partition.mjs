#!/usr/bin/env node
// CI runs the compiled `test:unit:main` and unitTests/resources suites only as shards on the default
// engine, so a file the shard globs stop selecting, or a shard script the workflow matrix stops
// running, silently loses that coverage.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '..');
const require = createRequire(path.join(repo, 'package.json'));
const { loadOptions } = require('mocha/lib/cli/options.cjs');
const collectFiles = require('mocha/lib/cli/collect-files.cjs');
const { parse } = require('yaml');
const { scripts } = require('./package.json');

process.chdir(repo);

function commandOf(name) {
	const command = scripts[name] ?? '';
	if (/[&|;<>`$\n\r]/.test(command)) throw new Error(`"${name}" is not a single command: ${command}`);
	const delegated = /^npm run (\S+) -- (.+)$/.exec(command);
	return delegated ? `${commandOf(delegated[1])} ${delegated[2]}` : command;
}

function filesOf(name) {
	const command = commandOf(name);
	const runner = /^(mocha|node unitTests\/runTypeStripTests\.mts --source-only) /;
	if (!runner.test(command)) throw new Error(`"${name}" is not a mocha or type-strip runner script: ${command}`);
	const args = (command.replace(runner, '').match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((arg) =>
		arg.replace(/["']/g, '')
	);
	const flag = args.find((arg) => arg.startsWith('-') && arg !== '--exclude');
	if (flag) throw new Error(`"${name}" passes ${flag}; a shard script takes only specs and --exclude`);
	const options = loadOptions(args);
	return new Set(
		collectFiles({ ...options, spec: options._, file: [] }).files.map((file) => path.relative(repo, file))
	);
}

const errors = [];

function partition(whole, shardNames) {
	const all = filesOf(whole);
	const shards = shardNames.map((name) => [name, filesOf(name)]);
	const owners = new Map();
	for (const [name, files] of shards) {
		if (files.size === 0) errors.push(`${name} selects no files`);
		for (const file of files) {
			if (!all.has(file)) errors.push(`${file} is in ${name} but not ${whole}`);
			if (owners.has(file)) errors.push(`${file} is in both ${owners.get(file)} and ${name}`);
			owners.set(file, name);
		}
	}
	for (const file of all) if (!owners.has(file)) errors.push(`${file} is in no ${whole} shard`);
	return shards;
}

const main = partition(
	'test:unit:main',
	['core', 'components', 'server', 'dataLayer'].map((shard) => `test:unit:main:${shard}`)
);
const sets = {};
for (const prefix of ['test:unit', 'test:unit:typestrip']) {
	sets[prefix] = partition(
		`${prefix}:resources`,
		['core:a-n', 'core:o-z', 'indexes'].map((shard) => `${prefix}:resources:${shard}`)
	);
}
for (const [index, [name, compiled]] of sets['test:unit'].entries()) {
	const native = sets['test:unit:typestrip'][index][1];
	const onlyCompiled = [...compiled].filter((file) => !native.has(file));
	const onlyNative = [...native].filter((file) => !compiled.has(file));
	if (onlyCompiled.length || onlyNative.length)
		errors.push(
			`the compiled and type-strip ${name.replace('test:unit:', '')} scripts select different files; only compiled: ${onlyCompiled.join(', ') || 'none'}; only type-strip: ${onlyNative.join(', ') || 'none'}`
		);
}

const { jobs } = parse(readFileSync('.github/workflows/unit-test.yml', 'utf8'));
for (const [job, shards] of [
	['unit-test', [...main, ...sets['test:unit']]],
	['unit-test-source', sets['test:unit:typestrip']],
]) {
	const { shard, include } = jobs[job].strategy.matrix;
	const run = new Set(include.filter((row) => shard.includes(row.shard)).map((row) => row.script));
	for (const [name] of shards) if (!run.has(name)) errors.push(`unit-test.yml job ${job} runs no shard with ${name}`);
}

if (errors.length) {
	for (const error of errors) console.error(`error: ${error}`);
	process.exit(1);
}
const sizes = (shards, prefix) =>
	shards.map(([name, files]) => `${name.slice(prefix.length)} ${files.size}`).join(', ');
console.log(
	`unit partition: main ${sizes(main, 'test:unit:main:')}; resources ${sizes(sets['test:unit'], 'test:unit:resources:')} (compiled and type-strip) — exact partitions`
);
