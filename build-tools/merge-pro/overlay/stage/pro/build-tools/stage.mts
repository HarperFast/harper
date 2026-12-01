#!/usr/bin/env node
// Rebuilds harper-pro's checkout layout in pro-stage/: this repository minus pro/ under core/, and
// pro/ at the top with its references to core moved back to ../core/… (the inverse of the merge's
// rewrite). pro's build, typecheck, tests, bundle and pack run inside it unchanged, and the published
// @harperfast/harper-pro keeps its layout. Why: pro/build-tools/DESIGN.md.
//
//   node pro/build-tools/stage.mts                 refresh pro-stage/
//   node pro/build-tools/stage.mts --run <script>  refresh, then `npm run <script>` inside it
//
// pro-stage/ is generated: edit pro/, never the stage. Each run rewrites what changed and deletes what
// the previous run staged that no longer exists; build outputs (dist/, studio/) are left alone.
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileReferences, mergedToPro, relocate } from '../../build-tools/moduleSpecifiers.mts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const STAGE = 'pro-stage';
const INVENTORY = '.stage-inventory.json';
const walkSkip = new Set(['.git', 'node_modules', 'dist', STAGE, 'studio', 'studio-src']);

type Manifest = Record<string, any>;
const dependencyGroups = ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies'] as const;
const sorted = (record: Record<string, string>) =>
	Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** The files to stage, as repo-relative POSIX paths: what git tracks plus untracked files it does not
 *  ignore, or a filesystem walk when there is no git (NO_USE_GIT, as in the Docker build). */
export function inventory(repo = root): string[] {
	const git =
		!process.env.NO_USE_GIT &&
		spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
			cwd: repo,
			encoding: 'utf8',
			maxBuffer: 1 << 30,
		});
	let files: string[];
	if (git && git.status === 0) {
		files = git.stdout.split('\0').filter(Boolean);
	} else {
		files = [];
		const walk = (directory: string) => {
			for (const entry of readdirSync(join(repo, directory), { withFileTypes: true })) {
				const path = directory ? `${directory}/${entry.name}` : entry.name;
				if (entry.isDirectory()) {
					if (!walkSkip.has(entry.name)) walk(path);
				} else if (!(directory === '' && entry.name.endsWith('.tgz'))) {
					files.push(path);
				}
			}
		};
		walk('');
	}
	return files.filter((path) => !path.startsWith(`${STAGE}/`) && exists(join(repo, path))).sort();
}

function exists(path: string) {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/** The published @harperfast/harper-pro manifest: pro/package.json with the dependencies it shares
 *  with harper added back from the root manifest, the root's overrides, and no workspaces. */
export function stageManifest(rootManifest: Manifest, proManifest: Manifest): Manifest {
	const manifest: Manifest = { ...proManifest };
	const runtime = { ...rootManifest.dependencies, ...rootManifest.optionalDependencies };
	for (const group of dependencyGroups) {
		for (const [name, spec] of Object.entries<string>(proManifest[group] ?? {})) {
			const rootSpec = group === 'peerDependencies' ? rootManifest.peerDependencies?.[name] : runtime[name];
			if (rootSpec !== undefined && (group !== 'peerDependencies' || rootSpec !== spec)) {
				throw new Error(`pro/package.json redeclares ${name} (${group}); harper's package.json declares it`);
			}
		}
	}
	manifest.dependencies = sorted({ ...rootManifest.dependencies, ...proManifest.dependencies });
	manifest.optionalDependencies = sorted({ ...rootManifest.optionalDependencies, ...proManifest.optionalDependencies });
	const devDependencies = { ...rootManifest.devDependencies, ...proManifest.devDependencies };
	for (const name of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
		delete devDependencies[name];
	}
	manifest.devDependencies = sorted(devDependencies);
	if (rootManifest.overrides) manifest.overrides = rootManifest.overrides;
	delete manifest.workspaces;
	return manifest;
}

/** The root lockfile re-rooted at the stage manifest: pro's identity and dependency declarations on
 *  the root entry, and no workspace entries. Every installed package keeps its root lock entry, which is
 *  what the shared node_modules holds. */
export function stageLock(lock: Manifest, manifest: Manifest): Manifest {
	const nested = Object.keys(lock.packages).filter((key) => key.startsWith('pro/'));
	if (nested.some((key) => key.startsWith('pro/node_modules/'))) {
		throw new Error(`package-lock.json nests pro dependencies under pro/node_modules: ${nested.join(', ')}`);
	}
	const packages: Manifest = {};
	const rootEntry: Manifest = { name: manifest.name, version: manifest.version };
	for (const field of ['license', 'bin', 'engines', ...dependencyGroups, 'peerDependenciesMeta']) {
		if (manifest[field] && Object.keys(manifest[field]).length) rootEntry[field] = manifest[field];
	}
	if (lock.packages['']?.hasInstallScript) rootEntry.hasInstallScript = true;
	packages[''] = rootEntry;
	for (const [key, entry] of Object.entries(lock.packages)) {
		if (key === '' || key === 'pro' || key.startsWith('pro/')) continue;
		if ((entry as Manifest).link && (entry as Manifest).resolved === 'pro') continue;
		packages[key] = entry;
	}
	return { ...lock, name: manifest.name, version: manifest.version, packages };
}

function writeIfChanged(path: string, content: Buffer | string, mode?: number) {
	const buffer = typeof content === 'string' ? Buffer.from(content) : content;
	if (existsSync(path) && !lstatSync(path).isSymbolicLink() && readFileSync(path).equals(buffer)) return false;
	mkdirSync(dirname(path), { recursive: true });
	rmSync(path, { force: true });
	writeFileSync(path, buffer);
	if (mode !== undefined) chmodSync(path, mode);
	return true;
}

function link(target: string, path: string) {
	if (exists(path)) {
		if (lstatSync(path).isSymbolicLink() && readlinkSync(path) === target) return;
		rmSync(path, { recursive: true, force: true });
	}
	symlinkSync(target, path, process.platform === 'win32' ? 'junction' : undefined);
}

/** node_modules for the stage: a link to each entry of the root install, plus `harper` → the stage
 *  root, which is what harper-pro's `harper: file:.` devDependency resolved to. */
function linkNodeModules(stage: string) {
	const modules = join(stage, 'node_modules');
	if (exists(modules) && lstatSync(modules).isSymbolicLink()) rmSync(modules);
	mkdirSync(modules, { recursive: true });
	const rootModules = join(root, 'node_modules');
	if (!existsSync(rootModules)) {
		console.error('no node_modules at the repository root yet: run npm ci there, then stage again');
		return;
	}
	const wanted = new Set(['harper', '.cache']);
	for (const entry of readdirSync(rootModules)) {
		if (entry === 'harper' || entry === '.cache' || entry === '.package-lock.json') continue;
		wanted.add(entry);
		const target = join(rootModules, entry);
		link(process.platform === 'win32' ? target : relative(modules, target), join(modules, entry));
	}
	link(process.platform === 'win32' ? stage : '..', join(modules, 'harper'));
	for (const entry of readdirSync(modules)) {
		if (!wanted.has(entry)) rmSync(join(modules, entry), { recursive: true, force: true });
	}
}

export function stage(repo = root) {
	const stageDir = join(repo, STAGE);
	mkdirSync(stageDir, { recursive: true });
	const files = inventory(repo);
	const collisions = files.filter((path) => path.startsWith('pro/core/') || path === 'pro/core');
	if (collisions.length) throw new Error(`pro/core/ would collide with the staged core: ${collisions.join(', ')}`);
	const staged = new Set<string>();
	let written = 0;
	for (const path of files) {
		if (path === 'pro/package.json') continue;
		const destination = mergedToPro(path);
		staged.add(destination);
		const source = join(repo, path);
		const target = join(stageDir, destination);
		const stat = lstatSync(source);
		if (stat.isSymbolicLink()) {
			mkdirSync(dirname(target), { recursive: true });
			link(readlinkSync(source), target);
			continue;
		}
		if (path.startsWith('pro/')) {
			const text = readFileSync(source, 'utf8');
			if (fileReferences(text, path).length) {
				if (writeIfChanged(target, relocate(text, path, mergedToPro).text, stat.mode)) written++;
				continue;
			}
		}
		if (existsSync(target) && !lstatSync(target).isSymbolicLink() && readFileSync(target).equals(readFileSync(source)))
			continue;
		mkdirSync(dirname(target), { recursive: true });
		rmSync(target, { force: true });
		copyFileSync(source, target);
		written++;
	}
	const rootManifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
	const manifest = stageManifest(rootManifest, JSON.parse(readFileSync(join(repo, 'pro/package.json'), 'utf8')));
	const lock = stageLock(JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8')), manifest);
	if (writeIfChanged(join(stageDir, 'package.json'), JSON.stringify(manifest, null, '\t') + '\n')) written++;
	if (writeIfChanged(join(stageDir, 'package-lock.json'), JSON.stringify(lock, null, '\t') + '\n')) written++;
	staged.add('package.json');
	staged.add('package-lock.json');

	const inventoryFile = join(stageDir, INVENTORY);
	const previous: string[] = existsSync(inventoryFile) ? JSON.parse(readFileSync(inventoryFile, 'utf8')) : [];
	let removed = 0;
	for (const path of previous) {
		if (staged.has(path)) continue;
		rmSync(join(stageDir, path), { force: true });
		removed++;
	}
	writeFileSync(inventoryFile, JSON.stringify([...staged].sort()) + '\n');
	if (repo === root) linkNodeModules(stageDir);
	return { files: staged.size, written, removed, stageDir };
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const result = stage();
	console.error(
		`staged ${result.files} files in ${posix.join(STAGE)} (${result.written} written, ${result.removed} removed)`
	);
	if (args[0] === '--run') {
		if (!args[1]) throw new Error('Usage: stage.mts --run <npm script> [args...]');
		const npm = spawnSync('npm', ['run', ...args.slice(1)], {
			cwd: result.stageDir,
			stdio: 'inherit',
			shell: process.platform === 'win32',
		});
		process.exitCode = npm.status ?? 1;
	} else if (args.length) {
		throw new Error(`Unknown arguments: ${args.join(' ')}`);
	}
}
