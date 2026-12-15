/**
 * Packs `target`'s platform package from `build/Release/harper.node` into the directory given, at the
 * version given or else Harper's package.json's, and prints the archive's path. `current` names this
 * machine's target.
 *
 * @example node native/scripts/pack.mts linux-x64-glibc native-pack 5.5.0
 */
import { currentTarget, ADDON_FILENAME } from '../lib/addon.ts';
import { platformManifest, TARGETS, type Target } from './targets.mts';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [named, destination, versionArgument] = process.argv.slice(2);
const target = (named === 'current' ? currentTarget() : named) as Target;
if (!TARGETS.includes(target) || !destination) {
	throw new Error(`usage: pack.mts <current|${TARGETS.join('|')}> <directory> [version]`);
}
const native = fileURLToPath(new URL('..', import.meta.url));
const version: string = versionArgument || JSON.parse(readFileSync(join(native, '..', 'package.json'), 'utf8')).version;
const out = resolve(destination);
mkdirSync(out, { recursive: true });

const manifest = platformManifest(target, version, process.env.HARPER_GIT_HEAD || process.env.GITHUB_SHA);
const directory = mkdtempSync(join(tmpdir(), 'harper-native-pack-'));
try {
	cpSync(join(native, 'build', 'Release', ADDON_FILENAME), join(directory, ADDON_FILENAME));
	cpSync(join(native, 'LICENSE'), join(directory, 'LICENSE'));
	cpSync(join(native, 'NOTICE'), join(directory, 'NOTICE'));
	writeFileSync(join(directory, 'package.json'), `${JSON.stringify(manifest, null, '\t')}\n`);
	const npm = spawnSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', out], {
		cwd: directory,
		encoding: 'utf8',
		timeout: 300_000,
		shell: process.platform === 'win32',
	});
	if (npm.status !== 0) {
		throw new Error(`npm pack in ${directory} failed: ${npm.stderr}`);
	}
	// npm 10 and 11 print an array; npm 12 keys the result by package name.
	const packed = JSON.parse(npm.stdout);
	const entry = Array.isArray(packed) ? packed[0] : packed[manifest.name];
	if (typeof entry?.filename !== 'string') {
		throw new Error(`npm pack named no archive for ${manifest.name}: ${npm.stdout}`);
	}
	console.log(join(out, entry.filename));
} finally {
	rmSync(directory, { recursive: true });
}
