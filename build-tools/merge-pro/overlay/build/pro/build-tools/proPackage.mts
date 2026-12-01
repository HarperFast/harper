#!/usr/bin/env node
// The @harperfast/harper-pro package, from this repository's one tree: harper's package (its files,
// dependencies and dist/) plus pro's sources and dist/pro/, under pro's manifest (pro/package.pro.json).
//
//   node pro/build-tools/proPackage.mts manifest            print the package.json
//   node pro/build-tools/proPackage.mts lock                print the matching package-lock.json
//   node pro/build-tools/proPackage.mts assemble <dir>      lay out the package to pack in <dir>
//
// Why the manifest is derived and how the entry works: pro/build-tools/DESIGN.md.
import { cpSync, existsSync, globSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

type Manifest = Record<string, any>;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
/** Core's bin hands control to this module when the package's dist/bin/harper.js runs (utility/packageUtils.js). */
export const PRO_ENTRY = 'dist/pro/bin/harper.js';
// Marks a directory assemble() laid out, the only kind it replaces. Not in the manifest's files, so not packed.
const ASSEMBLED = '.harper-pro-assembled';
/** pro's configuration template, which core reads from the manifest from its first module load. */
export const PRO_DEFAULT_CONFIG = 'pro/static/defaultConfig.yaml';

const sorted = (record: Record<string, string>) =>
	Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** pro's package.json: its own identity, runtime dependencies and files, plus everything of harper's. */
export function proManifest(rootManifest: Manifest, template: Manifest): Manifest {
	for (const group of ['dependencies', 'optionalDependencies'] as const) {
		for (const [name, spec] of Object.entries<string>(template[group] ?? {})) {
			if (rootManifest.dependencies?.[name] ?? rootManifest.optionalDependencies?.[name]) {
				throw new Error(`pro/package.pro.json redeclares harper's ${name}`);
			}
			// One install: pro's own dependencies are installed as harper's devDependencies.
			if (rootManifest.devDependencies?.[name] !== spec) {
				throw new Error(
					`pro ${name}@${spec} must match package.json devDependencies (${rootManifest.devDependencies?.[name]})`
				);
			}
		}
	}
	const dependencies = sorted({ ...rootManifest.dependencies, ...template.dependencies });
	const optionalDependencies = sorted({ ...rootManifest.optionalDependencies, ...template.optionalDependencies });
	const devDependencies = { ...rootManifest.devDependencies };
	for (const name of Object.keys({ ...dependencies, ...optionalDependencies })) delete devDependencies[name];
	// The published contract: main and bin name harper's bin, which hands control to pro's entry.
	const coreBin = String(rootManifest.bin?.harper ?? '').replace(/^\.\//, '');
	for (const path of [template.main, ...Object.values(template.bin ?? {})]) {
		if (path !== coreBin) throw new Error(`pro/package.pro.json main and bin must be ${coreBin}, not ${path}`);
	}
	if (PRO_ENTRY === coreBin) throw new Error(`pro's entry cannot be harper's bin (${coreBin})`);
	const { files: proFiles = [], ...identity } = template;
	return {
		...identity,
		// harper's package leaves pro's build out (`!dist/pro`); pro's ships it.
		files: [...rootManifest.files.filter((pattern: string) => pattern !== '!dist/pro'), ...proFiles],
		imports: rootManifest.imports,
		exports: rootManifest.exports,
		harper: { entry: PRO_ENTRY, defaultConfig: PRO_DEFAULT_CONFIG },
		dependencies,
		devDependencies: sorted(devDependencies),
		optionalDependencies,
		...(rootManifest.overrides ? { overrides: rootManifest.overrides } : {}),
	};
}

/** The root lock re-rooted at pro's manifest: every installed package keeps its entry. */
export function proLock(lock: Manifest, manifest: Manifest): Manifest {
	const rootEntry: Manifest = { name: manifest.name, version: manifest.version };
	for (const field of [
		'license',
		'bin',
		'engines',
		'dependencies',
		'optionalDependencies',
		'devDependencies',
		'peerDependencies',
		'peerDependenciesMeta',
	]) {
		if (manifest[field] && Object.keys(manifest[field]).length) rootEntry[field] = manifest[field];
	}
	if (lock.packages['']?.hasInstallScript) rootEntry.hasInstallScript = true;
	return { ...lock, name: manifest.name, version: manifest.version, packages: { ...lock.packages, '': rootEntry } };
}

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

export function manifest(repo = root) {
	return proManifest(readJson(join(repo, 'package.json')), readJson(join(repo, 'pro/package.pro.json')));
}

export function lock(repo = root) {
	return proLock(readJson(join(repo, 'package-lock.json')), manifest(repo));
}

/** Copies what the package ships into `directory`, with pro's manifest, lock, README and license at
 *  its root, and links node_modules for the dependency bundler. */
export function assemble(directory: string, repo = root) {
	const pkg = manifest(repo);
	const target = resolve(directory);
	const from = relative(target, resolve(repo));
	if (from === '' || (!from.startsWith('..') && !isAbsolute(from))) {
		throw new Error(`${target} contains the repository; assemble into a new directory`);
	}
	// Only a directory this function laid out is replaced.
	if (existsSync(target) && !existsSync(join(target, ASSEMBLED))) {
		throw new Error(`${target} exists and was not laid out by proPackage.mts; assemble into a new directory`);
	}
	rmSync(target, { recursive: true, force: true });
	mkdirSync(target, { recursive: true });
	directory = target;
	for (const pattern of pkg.files as string[]) {
		for (const path of globSync(pattern.replace(/\/$/, ''), { cwd: repo })) {
			mkdirSync(dirname(join(directory, path)), { recursive: true });
			cpSync(join(repo, path), join(directory, path), {
				recursive: true,
				filter: (source) => !/[\\/]node_modules([\\/]|$)/.test(source.slice(repo.length)),
			});
		}
	}
	for (const [from, to] of [
		['LICENSE', 'LICENSE'],
		['pro/LICENSE.md', 'LICENSE.md'],
		['pro/README.md', 'README.md'],
	]) {
		if (existsSync(join(repo, from))) cpSync(join(repo, from), join(directory, to));
	}
	// Provisioners and service definitions can name these two published Pro files directly.
	cpSync(join(repo, PRO_DEFAULT_CONFIG), join(directory, 'static/defaultConfig.yaml'));
	cpSync(join(repo, 'pro/bin/harperdb.js'), join(directory, 'dist/bin/harperdb.js'));
	writeFileSync(join(directory, 'package.json'), JSON.stringify(pkg, null, '\t') + '\n');
	writeFileSync(join(directory, 'package-lock.json'), JSON.stringify(lock(repo), null, '\t') + '\n');
	writeFileSync(join(directory, ASSEMBLED), '');
	symlinkSync(
		join(repo, 'node_modules'),
		join(directory, 'node_modules'),
		process.platform === 'win32' ? 'junction' : 'dir'
	);
	return directory;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
	const [command, target] = process.argv.slice(2);
	if (command === 'manifest') console.log(JSON.stringify(manifest(), null, '\t'));
	else if (command === 'lock') console.log(JSON.stringify(lock(), null, '\t'));
	else if (command === 'assemble' && target) console.log(assemble(resolve(target)));
	else throw new Error('Usage: proPackage.mts manifest | lock | assemble <dir>');
}
