#!/usr/bin/env node
// CI runs the full unitTests/resources tree through three shard scripts on both engines; other
// jobs run only named files, so a glob, LMDB script or matrix edit that drops a file silently loses
// coverage.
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

function filesOf(name) {
	const command = scripts[name];
	const runner = /^(mocha|node unitTests\/runTypeStripTests\.mts --source-only) /;
	if (!runner.test(command ?? '')) throw new Error(`"${name}" is not a mocha or type-strip runner script: ${command}`);
	const args = (command.replace(runner, '').match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((arg) =>
		arg.replace(/["']/g, '')
	);
	const options = loadOptions(args);
	return new Set(
		collectFiles({ ...options, spec: options._, file: [] }).files.map((file) => path.relative(repo, file))
	);
}

const errors = [];

function chainedCommands(name) {
	const command = scripts[name];
	if (typeof command !== 'string' || !command.trim()) {
		errors.push(`"${name}" is missing from package.json scripts`);
		return [];
	}
	return command
		.split('&&')
		.map((part) => part.trim())
		.filter(Boolean);
}

const sets = {};
for (const prefix of ['test:unit', 'test:unit:typestrip']) {
	const all = filesOf(`${prefix}:resources`);
	const shards = ['core:a-n', 'core:o-z', 'indexes'].map((shard) => [shard, filesOf(`${prefix}:resources:${shard}`)]);
	const owners = new Map();
	for (const [shard, files] of shards) {
		if (files.size === 0) errors.push(`${prefix}:resources:${shard} selects no files`);
		for (const file of files) {
			if (!all.has(file)) errors.push(`${file} is in ${prefix}:resources:${shard} but not ${prefix}:resources`);
			if (owners.has(file)) errors.push(`${file} is in both ${prefix}:resources:${owners.get(file)} and :${shard}`);
			owners.set(file, shard);
		}
	}
	for (const file of all) if (!owners.has(file)) errors.push(`${file} is in no ${prefix}:resources shard`);
	sets[prefix] = shards;
}
for (const [index, [shard, compiled]] of sets['test:unit'].entries()) {
	const native = sets['test:unit:typestrip'][index][1];
	const onlyCompiled = [...compiled].filter((file) => !native.has(file));
	const onlyNative = [...native].filter((file) => !compiled.has(file));
	if (onlyCompiled.length || onlyNative.length)
		errors.push(
			`the compiled and type-strip resources:${shard} scripts select different files; only compiled: ${onlyCompiled.join(', ') || 'none'}; only type-strip: ${onlyNative.join(', ') || 'none'}`
		);
}

for (const part of chainedCommands('test:unit:lmdb:non-resources')) {
	if (!part.startsWith('HARPER_STORAGE_ENGINE=lmdb '))
		errors.push(`test:unit:lmdb:non-resources command must start with "HARPER_STORAGE_ENGINE=lmdb ": ${part}`);
}

const lmdbFullExpected = new Set([
	'HARPER_STORAGE_ENGINE=lmdb npm run test:unit:resources',
	'npm run test:unit:lmdb:non-resources',
]);
const lmdbFullSeen = new Set();
for (const part of chainedCommands('test:unit:lmdb')) {
	if (!lmdbFullExpected.has(part))
		errors.push(
			`unexpected command in test:unit:lmdb: ${part} (if intentional, update lmdbFullExpected in build-tools/check-unit-partition.mjs)`
		);
	if (lmdbFullSeen.has(part)) errors.push(`duplicate command in test:unit:lmdb: ${part}`);
	lmdbFullSeen.add(part);
}
for (const expected of lmdbFullExpected) {
	if (!lmdbFullSeen.has(expected)) errors.push(`test:unit:lmdb is missing: ${expected}`);
}

const lmdbShardExpected = new Set([
	'HARPER_STORAGE_ENGINE=lmdb npm run test:unit:resources:core:a-n',
	'HARPER_STORAGE_ENGINE=lmdb npm run test:unit:resources:core:o-z',
	'HARPER_STORAGE_ENGINE=lmdb npm run test:unit:resources:indexes',
	'npm run test:unit:lmdb:non-resources',
]);
const lmdbShardOwners = new Map();
for (const shard of [
	'test:unit:lmdb:resources:core:a-n',
	'test:unit:lmdb:resources:core:o-z',
	'test:unit:lmdb:other',
]) {
	for (const part of chainedCommands(shard)) {
		if (!lmdbShardExpected.has(part))
			errors.push(
				`unexpected command in ${shard}: ${part} (if intentional, update lmdbShardExpected in build-tools/check-unit-partition.mjs)`
			);
		if (lmdbShardOwners.has(part)) errors.push(`${part} is in both ${lmdbShardOwners.get(part)} and ${shard}`);
		lmdbShardOwners.set(part, shard);
	}
}
for (const expected of lmdbShardExpected) {
	if (!lmdbShardOwners.has(expected)) errors.push(`${expected} is in no LMDB CI shard`);
}

const shardScripts = {
	'unit-test': {
		'resources-core-a-n': 'test:unit:resources:core:a-n',
		'resources-core-o-z': 'test:unit:resources:core:o-z',
		'resources-indexes': 'test:unit:resources:indexes',
		'lmdb-resources-a-n': 'test:unit:lmdb:resources:core:a-n',
		'lmdb-resources-o-z': 'test:unit:lmdb:resources:core:o-z',
		'lmdb-other': 'test:unit:lmdb:other',
	},
	'unit-test-source': {
		'resources-core-a-n': 'test:unit:typestrip:resources:core:a-n',
		'resources-core-o-z': 'test:unit:typestrip:resources:core:o-z',
		'resources-indexes': 'test:unit:typestrip:resources:indexes',
	},
};
const { jobs } = parse(readFileSync('.github/workflows/unit-test.yml', 'utf8'));
for (const [job, expected] of Object.entries(shardScripts)) {
	const { shard: shards, include } = jobs[job].strategy.matrix;
	// A later include row for the same shard overrides an earlier one, as in GitHub Actions.
	const scriptOf = new Map(include.map((row) => [row.shard, row.script]));
	for (const [shard, script] of Object.entries(expected)) {
		if (!shards.includes(shard) || scriptOf.get(shard) !== script)
			errors.push(`unit-test.yml job ${job} must run ${script} as shard ${shard}`);
	}
}

if (errors.length) {
	for (const error of errors) console.error(`error: ${error}`);
	process.exit(1);
}
console.log(
	`unit partition: ${sets['test:unit'].map(([shard, files]) => `${shard} ${files.size}`).join(', ')} — an exact partition in the compiled, type-strip, and LMDB scripts`
);
