#!/usr/bin/env node
// CI runs unitTests/resources as three shard scripts (core:a-n, core:o-z, indexes) on the default
// engine and delegates the LMDB CI shards to the same three scripts plus the non-resources LMDB
// suites, so a file the globs stop selecting or an LMDB shard script edit silently drops coverage.
import { createRequire } from 'node:module';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '..');
const require = createRequire(path.join(repo, 'package.json'));
const { loadOptions } = require('mocha/lib/cli/options.cjs');
const collectFiles = require('mocha/lib/cli/collect-files.cjs');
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

// Verify the LMDB CI shards partition test:unit:lmdb without dropping or doubling a subcommand.
const lmdbNonResources = chainedCommands('test:unit:lmdb:non-resources');
if (lmdbNonResources.length === 0) errors.push('test:unit:lmdb:non-resources selects no commands');
for (const part of lmdbNonResources) {
	if (!part.startsWith('HARPER_STORAGE_ENGINE=lmdb '))
		errors.push(`test:unit:lmdb:non-resources command does not set HARPER_STORAGE_ENGINE=lmdb: ${part}`);
}

const lmdbFullExpected = new Set([
	'HARPER_STORAGE_ENGINE=lmdb npm run test:unit:resources',
	'npm run test:unit:lmdb:non-resources',
]);
const lmdbFullSeen = new Set();
for (const part of chainedCommands('test:unit:lmdb')) {
	if (!lmdbFullExpected.has(part)) errors.push(`unexpected command in test:unit:lmdb: ${part}`);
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
	const parts = chainedCommands(shard);
	if (parts.length === 0) errors.push(`${shard} selects no commands`);
	for (const part of parts) {
		if (!lmdbShardExpected.has(part)) errors.push(`unexpected command in ${shard}: ${part}`);
		if (lmdbShardOwners.has(part)) errors.push(`${part} is in both ${lmdbShardOwners.get(part)} and ${shard}`);
		lmdbShardOwners.set(part, shard);
	}
}
for (const expected of lmdbShardExpected) {
	if (!lmdbShardOwners.has(expected)) errors.push(`${expected} is in no LMDB CI shard`);
}

if (errors.length) {
	for (const error of errors) console.error(`error: ${error}`);
	process.exit(1);
}
console.log(
	`unit partition: ${sets['test:unit'].map(([shard, files]) => `${shard} ${files.size}`).join(', ')} — an exact partition in the compiled, type-strip, and LMDB scripts`
);
