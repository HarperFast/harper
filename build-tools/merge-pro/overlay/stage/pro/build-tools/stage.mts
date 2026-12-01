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
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isScript, isTsconfig, mergedToPro, relocate } from '../../build-tools/moduleSpecifiers.mts';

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
	// A tracked path can be a directory on disk (replaced but not yet staged in git); skip it.
	return files
		.filter(
			(path) => !path.startsWith(`${STAGE}/`) && exists(join(repo, path)) && !lstatSync(join(repo, path)).isDirectory()
		)
		.sort();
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

function isFile(path: string) {
	return exists(path) && lstatSync(path).isFile();
}

const sameMode = (path: string, mode: number) => (lstatSync(path).mode & 0o777) === (mode & 0o777);

function writeInventory(file: string, paths: Set<string>) {
	const temporary = `${file}.${process.pid}.tmp`;
	writeFileSync(temporary, JSON.stringify([...paths].sort()) + '\n');
	renameSync(temporary, file);
}

function writeIfChanged(path: string, content: Buffer | string, mode?: number) {
	const buffer = typeof content === 'string' ? Buffer.from(content) : content;
	if (isFile(path) && (mode === undefined || sameMode(path, mode)) && readFileSync(path).equals(buffer)) return false;
	mkdirSync(dirname(path), { recursive: true });
	rmSync(path, { recursive: true, force: true });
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

/** node_modules for the stage: a link to each package of the root install, plus `harper` → the stage
 *  root, which is what harper-pro's `harper: file:.` devDependency resolved to. The pro workspace link
 *  (`@harperfast/harper-pro` → pro/, the unstaged tree) is left out. Returns false with no root install. */
function linkNodeModules(stage: string) {
	const rootModules = join(root, 'node_modules');
	if (!existsSync(rootModules)) return false;
	const modules = join(stage, 'node_modules');
	if (exists(modules) && lstatSync(modules).isSymbolicLink()) rmSync(modules);
	mkdirSync(modules, { recursive: true });
	const linkTo = (target: string, path: string) =>
		link(process.platform === 'win32' ? target : relative(dirname(path), target), path);
	const sync = (from: string, to: string, skip: Set<string>, keep: Set<string>) => {
		const wanted = new Set(keep);
		for (const entry of readdirSync(from)) {
			if (skip.has(entry)) continue;
			wanted.add(entry);
			if (entry.startsWith('@')) {
				const scope = join(to, entry);
				if (exists(scope) && lstatSync(scope).isSymbolicLink()) rmSync(scope);
				mkdirSync(scope, { recursive: true });
				sync(join(from, entry), scope, entry === '@harperfast' ? new Set(['harper-pro']) : new Set(), new Set());
			} else {
				linkTo(join(from, entry), join(to, entry));
			}
		}
		for (const entry of readdirSync(to)) {
			if (!wanted.has(entry)) rmSync(join(to, entry), { recursive: true, force: true });
		}
	};
	sync(
		rootModules,
		modules,
		new Set(['harper', '.cache', '.package-lock.json', '.bin']),
		new Set(['harper', '.cache', '.bin'])
	);
	linkTo(stage, join(modules, 'harper'));
	// Executables, without the ones npm linked to the pro workspace or the root harper package: those
	// point at unstaged files.
	const bin = join(modules, '.bin');
	if (exists(bin) && lstatSync(bin).isSymbolicLink()) rmSync(bin);
	mkdirSync(bin, { recursive: true });
	const rootBin = join(rootModules, '.bin');
	const real = realpathSync(root);
	const unstaged = [join(real, 'pro') + sep, join(real, 'dist') + sep];
	const bins = new Set<string>();
	for (const entry of existsSync(rootBin) ? readdirSync(rootBin) : []) {
		let target: string;
		try {
			target = realpathSync(join(rootBin, entry));
		} catch {
			continue;
		}
		if (unstaged.some((prefix) => target.startsWith(prefix))) continue;
		bins.add(entry);
		// Windows shims are files, which a junction cannot point at.
		if (process.platform === 'win32') copyFileSync(join(rootBin, entry), join(bin, entry));
		else linkTo(join(rootBin, entry), join(bin, entry));
	}
	for (const entry of readdirSync(bin)) if (!bins.has(entry)) rmSync(join(bin, entry), { force: true });
	return true;
}

export function stage(repo = root) {
	const stageDir = join(repo, STAGE);
	mkdirSync(stageDir, { recursive: true });
	const files = inventory(repo);
	const collisions = files.filter(
		(path) => path.startsWith('pro/core/') || path === 'pro/core' || path.startsWith(`pro/${INVENTORY}`)
	);
	if (collisions.length) throw new Error(`these would collide with the stage's own files: ${collisions.join(', ')}`);
	const inventoryFile = join(stageDir, INVENTORY);
	const previous: string[] = existsSync(inventoryFile) ? JSON.parse(readFileSync(inventoryFile, 'utf8')) : [];
	const staged = new Set<string>(['package.json', 'package-lock.json']);
	for (const path of files) if (path !== 'pro/package.json') staged.add(mergedToPro(path));
	// Record what this run may write before writing it, so an interrupted run's files are still
	// removed by the next one if their sources go away; then remove what is no longer staged.
	writeInventory(inventoryFile, new Set([...previous, ...staged]));
	let removed = 0;
	for (const path of previous) {
		if (staged.has(path)) continue;
		rmSync(join(stageDir, path), { recursive: true, force: true });
		removed++;
	}
	let written = 0;
	for (const path of files) {
		if (path === 'pro/package.json') continue;
		const source = join(repo, path);
		const target = join(stageDir, mergedToPro(path));
		const stat = lstatSync(source);
		if (stat.isSymbolicLink()) {
			mkdirSync(dirname(target), { recursive: true });
			link(readlinkSync(source), target);
			continue;
		}
		if (path.startsWith('pro/') && (isScript(path) || isTsconfig(path))) {
			const text = readFileSync(source, 'utf8');
			if (writeIfChanged(target, relocate(text, path, mergedToPro).text, stat.mode)) written++;
			continue;
		}
		if (isFile(target) && sameMode(target, stat.mode) && readFileSync(target).equals(readFileSync(source))) continue;
		mkdirSync(dirname(target), { recursive: true });
		rmSync(target, { recursive: true, force: true });
		copyFileSync(source, target);
		chmodSync(target, stat.mode);
		written++;
	}
	const rootManifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
	const manifest = stageManifest(rootManifest, JSON.parse(readFileSync(join(repo, 'pro/package.json'), 'utf8')));
	const lock = stageLock(JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8')), manifest);
	if (writeIfChanged(join(stageDir, 'package.json'), JSON.stringify(manifest, null, '\t') + '\n')) written++;
	if (writeIfChanged(join(stageDir, 'package-lock.json'), JSON.stringify(lock, null, '\t') + '\n')) written++;
	writeInventory(inventoryFile, staged);
	const linked = repo === root && linkNodeModules(stageDir);
	return { files: staged.size, written, removed, stageDir, linked };
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	const result = stage();
	console.error(
		`staged ${result.files} files in ${posix.join(STAGE)} (${result.written} written, ${result.removed} removed)`
	);
	if (!result.linked) {
		console.error('no node_modules at the repository root: run npm ci there, then stage again');
		process.exit(1);
	}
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
