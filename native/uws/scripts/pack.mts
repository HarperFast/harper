/**
 * Packs this platform's package from `build/Release/uws.node` and the facade from `dist/`, into
 * the directory given, and prints both archive paths.
 *
 * @example node scripts/pack.mts linux-x64-glibc ../../uws-pack
 */
import { BINDING_FILENAME, platformManifest, publishedFacadeManifest, TARGETS, type Target } from './targets.mts';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [target, destination] = process.argv.slice(2) as [Target, string];
if (!TARGETS.includes(target) || !destination) {
	throw new Error(`usage: pack.mts <${TARGETS.join('|')}> <directory>`);
}
const root = fileURLToPath(new URL('..', import.meta.url));
const facade = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const gitHead = process.env.GITHUB_SHA;
const out = resolve(destination);
mkdirSync(out, { recursive: true });

function pack(directory: string): string {
	const npm = spawnSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', out], {
		cwd: directory,
		encoding: 'utf8',
		timeout: 300_000,
		shell: process.platform === 'win32',
	});
	if (npm.status !== 0) {
		throw new Error(`npm pack in ${directory} failed: ${npm.stderr}`);
	}
	return join(out, JSON.parse(npm.stdout)[0].filename);
}

function stage(manifest: object, files: [string, string][]): string {
	const directory = mkdtempSync(join(tmpdir(), 'uws-pack-'));
	for (const [from, to] of files) {
		cpSync(join(root, from), join(directory, to), { recursive: true });
	}
	writeFileSync(join(directory, 'package.json'), `${JSON.stringify(manifest, null, '\t')}\n`);
	return directory;
}

const platformManifestValue = platformManifest(target, facade, gitHead);
const platformDirectory = stage(platformManifestValue, [
	[join('build', 'Release', BINDING_FILENAME), BINDING_FILENAME],
	['LICENSE', 'LICENSE'],
	['NOTICE', 'NOTICE'],
]);
writeFileSync(
	join(platformDirectory, 'README.md'),
	`# ${platformManifestValue.name}\n\nThe ${target} binding for [${facade.name}](https://www.npmjs.com/package/${facade.name}).\n`
);
const facadeDirectory = stage(publishedFacadeManifest(facade, gitHead), [
	['dist', 'dist'],
	['LICENSE', 'LICENSE'],
	['NOTICE', 'NOTICE'],
	['README.md', 'README.md'],
]);
try {
	console.log(pack(platformDirectory));
	console.log(pack(facadeDirectory));
} finally {
	rmSync(platformDirectory, { recursive: true });
	rmSync(facadeDirectory, { recursive: true });
}
