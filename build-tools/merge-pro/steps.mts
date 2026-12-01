// The ordinary commits on top of the merge. Each step edits the merged tree and returns its commit
// message. Steps edit by program where the input can vary between release lines and stop with an error
// when an expected anchor is missing; files they replace outright are guarded by the hash of the
// original they were written against (overlay/manifest.json).
import { execFileSync, spawnSync } from 'node:child_process';
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { mergedToPro, proToMerged, relocate } from './overlay/stage/build-tools/moduleSpecifiers.mts';
import {
	droppedWorkflows,
	liveWorkflows,
	releaseWorkflows,
	specialWorkflows,
	transformDockerfile,
	transformWorkflow,
} from './workflows.mts';

export type Context = {
	harper: string;
	original: string;
	branch: string;
	harperSha: string;
	proSha: string;
	scriptDir: string;
	run: (command: string, args: string[], cwd: string, options?: { input?: string; quiet?: boolean }) => string;
	git: (cwd: string, ...args: string[]) => string;
};

export type Step = { title: string; apply: (context: Context) => string };

const readText = (root: string, path: string) => readFileSync(join(root, path), 'utf8');
const writeText = (root: string, path: string, text: string) => {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
};
const readJson = (root: string, path: string) => JSON.parse(readText(root, path));
const writeJson = (root: string, path: string, value: unknown) =>
	writeText(root, path, JSON.stringify(value, null, '\t') + '\n');
const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

function trackedFiles(root: string, ...pathspec: string[]) {
	return execFileSync('git', ['ls-files', '-z', '--', ...pathspec], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 30 })
		.split('\0')
		.filter(Boolean);
}

/** Replaces `anchor` (which must occur exactly once) in a file. */
function edit(root: string, path: string, anchor: string | RegExp, replacement: string) {
	const text = readText(root, path);
	const matches =
		typeof anchor === 'string' ? text.split(anchor).length - 1 : (text.match(new RegExp(anchor, 'g')) ?? []).length;
	if (matches !== 1) throw new Error(`${path}: expected one match for ${anchor}, found ${matches}; port this step`);
	writeText(root, path, text.replace(anchor, replacement));
}

function resolves(root: string, target: string) {
	const candidates = [target];
	for (const extension of ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json', '.d.ts'])
		candidates.push(target + extension);
	if (/\.[cm]?js$/.test(target)) candidates.push(target.replace(/js$/, 'ts'));
	candidates.push(join(target, 'index.ts'), join(target, 'index.js'));
	return candidates.some((candidate) => existsSync(join(root, candidate)));
}

const rewriteImports: Step = {
	title: "Rewrite harper-pro's imports of core",
	apply({ harper }) {
		const unresolved: string[] = [];
		let files = 0;
		let count = 0;
		for (const path of trackedFiles(harper, 'pro/')) {
			const before = readFileSync(join(harper, path), 'utf8');
			const proPath = path.slice('pro/'.length);
			const { text, relocations } = relocate(before, proPath, proToMerged);
			if (relocations.length === 0) continue;
			const back = relocate(text, path, mergedToPro).text;
			if (back !== before) throw new Error(`${path}: the import rewrite does not round-trip; fix moduleSpecifiers.mts`);
			for (const { reference, target } of relocations) {
				const merged = proToMerged(target);
				// A tsconfig glob may match nothing (harper-pro's include list names
				// `core/launchServiceSCripts`, which matches only on a case-insensitive filesystem).
				if (/[*?{[]/.test(merged) || /^(pro\/)?dist(\/|$)/.test(merged)) continue;
				if (!resolves(harper, merged)) unresolved.push(`${path}: ${reference.text} -> ${merged}`);
			}
			writeFileSync(join(harper, path), text);
			files++;
			count += relocations.length;
		}
		if (unresolved.length) {
			throw new Error(`These core references do not resolve in harper ${'\n  '}${unresolved.join('\n  ')}`);
		}
		console.log(`rewrote ${count} references in ${files} files`);
		return [
			"Rewrite harper-pro's imports of core to their merged locations",
			'',
			`${count} relative references in ${files} files under pro/ named core through ../core/…; they now`,
			"name the same files at this repository's root. pro/build-tools/stage.mts applies the inverse to",
			'rebuild the harper-pro layout for building and packaging; the merge script checked that the two',
			'directions round-trip byte for byte and that every rewritten target exists.',
		].join('\n');
	},
};

const dependencyGroups = ['dependencies', 'optionalDependencies', 'devDependencies'] as const;

/** Inserts `key` after `after` in a JSON object, keeping the rest of its order. */
function insertAfter(object: Record<string, unknown>, after: string, key: string, value: unknown) {
	if (!(after in object)) throw new Error(`expected a ${after} field to insert ${key} after`);
	const entries = Object.entries(object).filter(([name]) => name !== key);
	const index = entries.findIndex(([name]) => name === after);
	entries.splice(index + 1, 0, [key, value]);
	return Object.fromEntries(entries);
}

const proScripts = {
	'pro': 'node pro/build-tools/stage.mts --run',
	'pro:stage': 'node pro/build-tools/stage.mts',
	'pro:package': './pro/build-tools/build-pro.sh',
};

const staleProDevDependencies = ['@harperfast/fulltext-previous', '@harperfast/fulltext-v07'];

const combineManifests: Step = {
	title: 'Combine the two manifests and lockfiles into an npm workspace',
	apply({ harper, original, run }) {
		const root = readJson(harper, 'package.json');
		const pro = readJson(harper, 'pro/package.json');
		const kept: Record<string, Record<string, string>> = {};
		const removed: string[] = [];
		for (const group of dependencyGroups) {
			kept[group] = {};
			for (const [name, spec] of Object.entries<string>(pro[group] ?? {})) {
				const rootSpec = root.dependencies?.[name] ?? root.optionalDependencies?.[name] ?? root.devDependencies?.[name];
				const rootRuntime = name in (root.dependencies ?? {}) || name in (root.optionalDependencies ?? {});
				const rootGroup = ['dependencies', 'optionalDependencies'].find((field) => name in (root[field] ?? {}));
				if (group !== 'devDependencies' && rootGroup && rootGroup !== group) {
					throw new Error(`pro declares ${name} in ${group}, harper in ${rootGroup}; reconcile before merging`);
				}
				if (rootSpec === undefined || (group !== 'devDependencies' && !rootRuntime)) {
					if (rootSpec !== undefined && rootSpec !== spec) {
						throw new Error(`pro ${group} ${name}@${spec} differs from harper's ${rootSpec}; reconcile before merging`);
					}
					kept[group][name] = spec;
				} else if (rootSpec !== spec) {
					throw new Error(`pro ${group} ${name}@${spec} differs from harper's ${rootSpec}; reconcile before merging`);
				} else {
					removed.push(name);
				}
			}
		}
		if (JSON.stringify(pro.overrides ?? {}) !== JSON.stringify(root.overrides ?? {})) {
			throw new Error('pro and harper declare different overrides; npm honours only the root ones');
		}
		// harper-pro still carried two aliased fulltext engines that core had dropped (core installs
		// earlier engines on demand: test:fulltext:install-previous) and asserts the checkout holds one.
		// Nothing in pro/ names them.
		for (const name of staleProDevDependencies) {
			if (!(name in kept.devDependencies)) throw new Error(`pro has no devDependency ${name} to drop; port this step`);
			const grep = spawnSync(
				'git',
				['grep', '-l', '-F', name, '--', 'pro', ':!pro/package.json', ':!pro/package-lock.json'],
				{
					cwd: harper,
					encoding: 'utf8',
				}
			);
			if (grep.status !== 1) throw new Error(`${name} is used by ${grep.stdout.trim() || grep.stderr}; port this step`);
			delete kept.devDependencies[name];
		}
		const proManifest: Record<string, unknown> = { ...pro };
		for (const group of dependencyGroups) {
			if (Object.keys(kept[group]).length) proManifest[group] = kept[group];
			else delete proManifest[group];
		}
		delete proManifest.overrides;
		const scripts = { ...pro.scripts };
		for (const name of ['core:sync', 'core:set-branch']) {
			if (!(name in scripts)) throw new Error(`pro/package.json has no ${name} script; port this step`);
			delete scripts[name];
		}
		proManifest.scripts = scripts;
		writeJson(harper, 'pro/package.json', proManifest);

		let rootManifest = insertAfter(root, 'files', 'workspaces', ['pro']);
		rootManifest.scripts = { ...root.scripts, ...proScripts };
		writeJson(harper, 'package.json', rootManifest);

		// Seed the root lock with the packages only harper-pro's lock has, so npm keeps the versions
		// harper-pro locked for its own dependencies instead of resolving them afresh from the registry.
		const proLock = readJson(original, 'package-lock.json');
		const lock = readJson(harper, 'package-lock.json');
		let seeded = 0;
		for (const [key, entry] of Object.entries(proLock.packages)) {
			if (!key.startsWith('node_modules/') || key in lock.packages) continue;
			lock.packages[key] = entry;
			seeded++;
		}
		writeJson(harper, 'package-lock.json', lock);
		rmSync(join(harper, 'pro/package-lock.json'));
		run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], harper);
		const merged = readJson(harper, 'package-lock.json');
		const nested = Object.keys(merged.packages).filter((key) => key.startsWith('pro/node_modules/'));
		if (nested.length) throw new Error(`npm nested pro dependencies the stage cannot see: ${nested.join(', ')}`);
		// npm writes two-space JSON; keep the lockfile's existing format so the diff is only content.
		const relocked = JSON.stringify(merged, null, '\t') + '\n';
		writeText(harper, 'package-lock.json', relocked);
		return [
			'Combine the two manifests and lockfiles into an npm workspace',
			'',
			'One lockfile and one install for both products. The root package.json stays the harper manifest',
			'and lists pro/ as a workspace; pro/package.json stays the @harperfast/harper-pro manifest but',
			`declares only what pro adds (${removed.length} dependencies it shared with harper at identical`,
			'specs are dropped, so each dependency is declared once), plus the two aliased fulltext engines',
			'harper-pro still carried after core dropped them (nothing in pro/ names them, and core asserts',
			'its checkout holds one fulltext engine). pro/build-tools/stage.mts derives the',
			"full pro manifest and lockfile from the two when it rebuilds harper-pro's layout.",
			'',
			`The root lock was seeded with ${seeded} entries from harper-pro's lock before npm re-locked it,`,
			'so pro-only packages keep the versions harper-pro had locked. pro/package-lock.json is removed,',
			'and so are the core:sync and core:set-branch scripts.',
		].join('\n');
	},
};

const overlayRoot = (context: Context) => join(context.scriptDir, 'overlay');

/** Copies overlay/<group>/** into the tree. A file the overlay replaces must still be the original it
 *  was written against (overlay/manifest.json), so a release line whose copy differs stops here. */
function copyOverlay(context: Context, group: string) {
	const manifest = JSON.parse(readFileSync(join(overlayRoot(context), 'manifest.json'), 'utf8'));
	const source = join(overlayRoot(context), group);
	const files = execFileSync('find', ['.', '-type', 'f'], { cwd: source, encoding: 'utf8' })
		.split('\n')
		.filter(Boolean)
		.map((path) => path.slice(2))
		.sort();
	for (const path of files) {
		const target = join(context.harper, path);
		if (existsSync(target)) {
			const expected = manifest.replaces[path];
			const actual = sha256(readFileSync(target));
			if (expected !== actual) {
				throw new Error(
					`${path} differs from the version overlay/${group}/${path} replaces (${actual}); port the overlay`
				);
			}
		}
		mkdirSync(dirname(target), { recursive: true });
		cpSync(join(source, path), target);
	}
	return files;
}

function remove(context: Context, ...paths: string[]) {
	for (const path of paths) {
		if (!existsSync(join(context.harper, path))) throw new Error(`expected ${path} to exist; port this step`);
		context.git(context.harper, 'rm', '--quiet', '-r', path);
	}
}

/** Replaces a Markdown section (its heading line through the line before the next `## `). */
function replaceSection(root: string, path: string, heading: string, replacement: string) {
	const text = readText(root, path);
	const start = text.indexOf(`\n${heading}`);
	if (start < 0) throw new Error(`${path}: no section ${heading}; port this step`);
	const next = text.indexOf('\n## ', start + 1);
	writeText(root, path, text.slice(0, start + 1) + replacement + (next < 0 ? '' : text.slice(next)));
}

const stagedBuild: Step = {
	title: 'Build, test and package pro from a staged harper-pro layout',
	apply(context) {
		const { harper } = context;
		copyOverlay(context, 'stage');
		remove(
			context,
			'pro/build-tools/sync-core.sh',
			'pro/build-tools/set-core-branch.sh',
			'pro/build-tools/core-sync-guard.sh',
			'pro/build-tools/companion-check.test.mjs',
			'pro/unitTests/build-tools/coreSyncGuard.test.mjs'
		);
		// The bundler copies each bundled package from the stage's node_modules, whose entries link into
		// the root install; and harper's packed manifest must not carry the new workspaces field.
		edit(
			harper,
			'build-tools/bundleDependencies.ts',
			'\tdevDependencies?: Record<string, string>;\n',
			'\tdevDependencies?: Record<string, string>;\n\tworkspaces?: string[];\n'
		);
		edit(
			harper,
			'build-tools/bundleDependencies.ts',
			'\t\tconst original = join(source, key);\n',
			'\t\tconst original = realpathSync(join(source, key));\n'
		);
		edit(
			harper,
			'build-tools/bundleDependencies.ts',
			'\tdelete manifest.devDependencies;\n',
			'\tdelete manifest.devDependencies;\n\tdelete manifest.workspaces;\n'
		);
		edit(
			harper,
			'build-tools/bundleDependencies.ts',
			"\tif (existsSync(join(root, 'npm-shrinkwrap.json'))) throw new Error('Release must not contain npm-shrinkwrap.json');\n",
			"\tif (existsSync(join(root, 'npm-shrinkwrap.json'))) throw new Error('Release must not contain npm-shrinkwrap.json');\n\tif (manifest.workspaces) throw new Error('Release manifest must not declare workspaces');\n"
		);
		writeText(
			harper,
			'.gitignore',
			readText(harper, '.gitignore') + '\n# Generated harper-pro layout (pro/build-tools/stage.mts)\n/pro-stage/\n'
		);
		const dockerignore = readText(harper, '.dockerignore');
		writeText(
			harper,
			'.dockerignore',
			dockerignore.replace(/\n?$/, '\n') + '/pro-stage/\n/harperfast-harper-pro-*.tgz\n'
		);
		edit(
			harper,
			'build-tools/DESIGN.md',
			'Neither is present in core’s lock, so these exclusions do not change core’s bundle.',
			'Both are in the lock now that pro/ is a workspace, but only as the pro workspace’s dependencies, never the root’s, so these exclusions do not change core’s bundle.'
		);
		// sync-core.sh used to fold core's devDependency specs into pro's production entries; the stage
		// manifest does that now, and stage.test.mjs tests it.
		const bundleTest = 'pro/unitTests/build-tools/bundleDependencies.test.mjs';
		const text = readText(harper, bundleTest);
		const start = text.indexOf("\n\tdescribe('sync-core', () => {");
		// The block ends at the first line that closes at its own indentation.
		const close = text.indexOf('\n\t});', start + 1);
		const end = close + '\n\t});'.length;
		if (start < 0 || close < 0 || text.slice(start + 1, close).includes('\n\tdescribe(')) {
			throw new Error(`${bundleTest}: could not isolate the sync-core block; port this step`);
		}
		writeText(harper, bundleTest, text.slice(0, start) + text.slice(end));
		edit(
			harper,
			'pro/build-tools/DESIGN.md',
			'Packaging installs with `npm ci --ignore-scripts`, like core.',
			'Packaging installs once, at the repository root, with `npm ci --ignore-scripts`, like core.'
		);
		edit(
			harper,
			'pro/build-tools/DESIGN.md',
			"`sync-core.sh` folds core's development spec into the production entry, and `unitTests/build-tools/bundleDependencies.test.mjs` checks the manifest and lock.",
			'The staged manifest drops a shipped package from its devDependencies (`stage.mts`); `unitTests/build-tools/bundleDependencies.test.mjs` and `stage.test.mjs` check the manifest and lock.'
		);
		replaceSection(
			harper,
			'pro/build-tools/DESIGN.md',
			'## A core sync warns',
			readFileSync(join(overlayRoot(context), 'stage-design.md'), 'utf8')
		);
		return [
			'Build, test and package pro from a staged harper-pro layout',
			'',
			'The published @harperfast/harper-pro keeps the layout it had with core as a submodule (core/,',
			"dist/core/, dist/replication/, …), and pro's build, tests and package scripts expect it. That",
			"layout is the inverse of this repository's (pro under core rather than core under pro), so",
			'pro/build-tools/stage.mts rebuilds it in the gitignored pro-stage/: the repository minus pro/',
			'under core/, pro/ at the top with its references to core moved back, a manifest and lock derived',
			"from the root lock, and node_modules linked to the root install. pro's own scripts run there",
			'unchanged: npm run pro -- <script>. pro/build-tools/build-pro.sh now installs once at the root,',
			'stages, and builds, bundles and packs in the stage.',
			'',
			'build-tools/moduleSpecifiers.mts holds the relocation shared by the stage, the merge and the',
			'boundary check. build-tools/bundleDependencies.ts reads bundled packages through realpathSync',
			"(the stage's node_modules entries are links) and drops the new workspaces field from the",
			"packed manifest, so harper's published package.json does not change.",
			'',
			'sync-core.sh, set-core-branch.sh, core-sync-guard.sh, companion-check.test.mjs and their tests',
			'go: there is no submodule to sync and no companion PR to check.',
		].join('\n');
	},
};

const boundaryChecks: Step = {
	title: 'Check that harper neither imports nor packages pro',
	apply(context) {
		const { harper } = context;
		copyOverlay(context, 'boundary');
		const manifest = readJson(harper, 'package.json');
		manifest.scripts = {
			...manifest.scripts,
			'check:pro-boundary': 'node build-tools/check-pro-boundary.mts',
			'check:harper-pack': 'node build-tools/check-harper-pack.mts',
		};
		writeJson(harper, 'package.json', manifest);
		// The release archive, too: a dry run of the checkout cannot see what a build adds to dist/.
		edit(
			harper,
			'build-tools/build.sh',
			'node build-tools/bundleDependencies.ts check "$PWD/node_modules/.cache/harper-package/packed" "$PWD/package-lock.json"\n',
			'node build-tools/bundleDependencies.ts check "$PWD/node_modules/.cache/harper-package/packed" "$PWD/package-lock.json"\nnode build-tools/check-harper-pack.mts --packed "$PWD/node_modules/.cache/harper-package/packed"\n'
		);
		edit(
			harper,
			'.github/workflows/lint-code.yaml',
			'      - run: npm run check:unit-partition\n',
			'      - run: npm run check:unit-partition\n      - run: npm run check:pro-boundary\n      - run: npm run check:harper-pack\n'
		);
		return [
			'Check that harper neither imports nor packages pro',
			'',
			'build-tools/check-pro-boundary.mts fails on any edge from outside pro/ into pro/: module',
			'specifiers (static, type-only, dynamic, require, require.resolve), new URL(…, import.meta.url),',
			'triple-slash paths, @harperfast/harper-pro and its subpaths, tsconfig paths and globs that reach',
			"pro/, and the root manifest's entry points. Core loads pro only at runtime, through the",
			'HARPER_BUILTIN_COMPONENTS registrations pro/bin/harper.js makes, resolved against PACKAGE_ROOT;',
			'the check keeps that channel to pro by also failing an @/pro/… registration made outside pro/.',
			'',
			'build-tools/check-harper-pack.mts fails if npm pack --dry-run for harper lists a file from pro/,',
			'pro-stage/, dist/pro/ or the pro workspace link. Both run in the lint workflow.',
		].join('\n');
	},
};

const scopeChecks: Step = {
	title: "Keep harper's repository-wide checks to harper's tree",
	apply({ harper }) {
		edit(harper, '.oxlintrc.json', '"ignorePatterns": [', '"ignorePatterns": ["pro-stage/**", ');
		// pro/ keeps its own design-doc index (pro/DESIGN.md), budgets and links in harper-pro's terms.
		edit(
			harper,
			'build-tools/check-design-docs.mjs',
			"const SKIP = new Set(['node_modules', 'dist', '.git', '.claude', 'fixtures']);\n",
			"const SKIP = new Set(['node_modules', 'dist', '.git', '.claude', 'fixtures']);\n// pro/ keeps its own index (pro/DESIGN.md) and budgets; pro-stage/ is generated.\nconst TOP_SKIP = new Set(['pro', 'pro-stage']);\n"
		);
		edit(
			harper,
			'build-tools/check-design-docs.mjs',
			'if (!SKIP.has(entry.name)) walk(file);',
			'if (!SKIP.has(entry.name) && !TOP_SKIP.has(file)) walk(file);'
		);
		edit(
			harper,
			'build-tools/check-design-docs.mjs',
			"if (!['node_modules', 'dist', '.git', '.claude'].includes(entry.name)) walk(file);",
			"if (!['node_modules', 'dist', '.git', '.claude'].includes(entry.name) && file !== 'pro-stage') walk(file);"
		);
		edit(
			harper,
			'unitTests/utility/watchPath.test.js',
			"\t\t\t'integrationTests',\n",
			"\t\t\t'integrationTests',\n\t\t\t'pro',\n\t\t\t'pro-stage',\n"
		);
		return [
			"Keep harper's repository-wide checks to harper's tree",
			'',
			'Three harper checks walk the whole checkout. check-design-docs.mjs skips pro/, which keeps its',
			'own design-doc index (pro/DESIGN.md) and links in harper-pro terms; watchPath.test.js audits',
			"harper's watch sites, not pro's; oxlint skips the generated pro-stage/. All three skip",
			'pro-stage/, a generated copy of the tree.',
		].join('\n');
	},
};

const moveWorkflows: Step = {
	title: "Move harper-pro's workflows into .github/workflows",
	apply(context) {
		const { harper } = context;
		const moved: string[] = [];
		const dropped: string[] = [];
		const kept: string[] = [];
		for (const path of trackedFiles(harper, 'pro/.github/workflows/')) {
			const name = posix.basename(path);
			const text = readText(harper, path);
			const transform = (source: string) =>
				specialWorkflows[name] ? specialWorkflows[name](source) : transformWorkflow(source, name);
			if (name in droppedWorkflows) {
				context.git(harper, 'rm', '--quiet', path);
				dropped.push(`- ${name}: ${droppedWorkflows[name]}`);
			} else if (releaseWorkflows.has(name)) {
				writeText(harper, path, transform(text));
				kept.push(`- ${name}`);
			} else if (liveWorkflows.has(name)) {
				const target = `.github/workflows/pro-${name}`;
				if (existsSync(join(harper, target))) throw new Error(`${target} already exists`);
				writeText(harper, target, transform(text));
				context.git(harper, 'rm', '--quiet', path);
				moved.push(target);
			} else {
				// Fail closed: a workflow nobody classified could publish, tag or announce.
				throw new Error(`pro/.github/workflows/${name} is not classified as live, release or dropped; port this step`);
			}
		}
		for (const name of [...liveWorkflows, ...releaseWorkflows]) {
			if (
				!existsSync(join(harper, `.github/workflows/pro-${name}`)) &&
				!existsSync(join(harper, `pro/.github/workflows/${name}`))
			) {
				throw new Error(`pro has no ${name}; port this step`);
			}
		}
		for (const name of Object.keys(droppedWorkflows)) {
			if (!dropped.some((line) => line.startsWith(`- ${name}:`)))
				throw new Error(`pro has no ${name} to drop; port this step`);
		}
		// It tests the cherry-pick-patch.yml dropped above.
		remove(context, 'pro/unitTests/github/cherryPickPatch.test.mjs');
		for (const dockerfile of ['pro/Dockerfile', 'pro/Dockerfile-gpu', 'pro/Dockerfile-openshift']) {
			writeText(harper, dockerfile, transformDockerfile(readText(harper, dockerfile), dockerfile));
		}
		return [
			"Move harper-pro's workflows into .github/workflows",
			'',
			`${moved.length} workflows move to .github/workflows/pro-*. In each job that checks out the`,
			'repository, install, rebuild and action steps stay at the root (one install), a "Stage the',
			'harper-pro layout" step follows them, and the other run steps default to pro-stage/, where',
			"pro's paths (core/… included) mean what they meant in harper-pro. Workflow and job names gain a",
			'"Pro" prefix so their checks cannot collide with harper\'s required-check names; submodule',
			'checkouts go; trigger path filters, artifact paths and workspace paths follow the files.',
			"The Dockerfiles build from the repository root: npm run pro:package, and the stage's lock.",
			'',
			'Dropped:',
			...dropped,
			'',
			'Left in pro/.github/workflows, where Actions does not run them, rewritten in place for the root:',
			"they react to the same tags and releases as harper's release workflows, and running them needs",
			'one release flow that builds and attaches both archives (a cutover decision):',
			...kept,
		].join('\n');
	},
};

const licensing: Step = {
	title: 'State which directories are under which license',
	apply({ harper }) {
		edit(
			harper,
			'README.md',
			'[Harper Pro](https://github.com/harperfast/harper-pro) is the source-available distribution of Harper, built on top of this open source `harper` core.',
			'[Harper Pro](./pro) is the source-available distribution of Harper, built on top of this open source `harper` core and kept in this repository under [`pro/`](./pro).'
		);
		edit(
			harper,
			'README.md',
			/## License\n\n[^\n]*\n/,
			[
				'## License',
				'',
				'This repository holds two products under two licenses, separated by directory:',
				'',
				'- Everything outside [`pro/`](./pro) is Harper, available under the Apache-2.0 License ([LICENSE](./LICENSE)) and published as the `harper` npm package.',
				'- Everything under [`pro/`](./pro) is Harper Pro, available under the Elastic License 2.0 ([pro/LICENSE.md](./pro/LICENSE.md)) and published, together with Harper, as `@harperfast/harper-pro`.',
				'',
				'Code outside `pro/` never imports from `pro/`, and the `harper` package contains no file from it: `npm run check:pro-boundary` and `npm run check:harper-pack` check both. See the [License FAQ](https://harper.fast/resources/licensing-faq) for more information.',
				'',
			].join('\n')
		);
		edit(
			harper,
			'AGENTS.md',
			'### Non-source\n',
			[
				'### Harper Pro (`pro/`)',
				'',
				"- **`pro/`** — Harper Pro (Elastic-2.0): replication, certificate and key custody, licensing, analytics, clone-node, WAF, with their tests, benchmarks, docs and build tools. Merged from harper-pro with its history; this repository's root is what its `core/` submodule was. Nothing outside `pro/` may import from it (`npm run check:pro-boundary`); core loads pro only through the `HARPER_BUILTIN_COMPONENTS` registrations `pro/bin/harper.js` makes. pro's scripts run in the generated, gitignored `pro-stage/`, which rebuilds harper-pro's layout: `npm run pro -- <script>` (`build`, `typecheck`, `test:unit`, `test:integration:cluster`, …). Edit `pro/`, never `pro-stage/`. **See [pro/build-tools/DESIGN.md](pro/build-tools/DESIGN.md)** and [pro/AGENTS.md](pro/AGENTS.md).",
				'',
				'### Non-source',
				'',
			].join('\n')
		);
		const proAgents = readText(harper, 'pro/AGENTS.md');
		const marker = '\n---\n';
		const at = proAgents.indexOf(marker);
		if (at < 0) throw new Error('pro/AGENTS.md: no --- after its header; port this step');
		writeText(
			harper,
			'pro/AGENTS.md',
			proAgents.slice(0, at) +
				"\n> **Merged repository.** harper-pro now lives under `pro/` in the harper repository, and the repository root is what `core/` was. Edit core files at the root and pro files under `pro/`. pro's scripts run in the generated `pro-stage/` (`npm run pro -- <script>` from the root), where the old layout, and every `core/…` path below, still holds. The submodule, sync-core and companion-PR instructions below no longer apply.\n" +
				proAgents.slice(at)
		);
		return [
			'State which directories are under which license',
			'',
			'The root LICENSE stays Apache-2.0, unchanged; pro/LICENSE.md, merged with harper-pro, carries the',
			"Elastic License 2.0. README's License section now says which directories each covers and that",
			'the boundary is checked; AGENTS.md and pro/AGENTS.md describe the merged layout.',
		].join('\n');
	},
};

/** A script as the TypeScript printer reprints it, without comments, trailing commas or layout, so a
 *  reformatting that only rewraps lines compares equal. */
function normalized(text: string, fileName: string) {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
	return ts
		.createPrinter({ removeComments: true })
		.printFile(source)
		.replace(/,(\s*[\]})])/g, '$1')
		.replace(/\s+/g, ' ');
}

const format: Step = {
	title: 'Format what the follow-up commits changed',
	apply(context) {
		const { harper, run } = context;
		const merge = context.git(harper, 'log', '--merges', '-1', '--format=%H');
		const changed = context
			.git(harper, 'diff', '--name-only', '--no-renames', '--diff-filter=AM', '-z', merge, 'HEAD')
			.split('\0')
			.filter(Boolean);
		const before = new Map(changed.map((path) => [path, readText(harper, path)]));
		run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], harper, { quiet: true });
		run('npx', ['prettier', '--write', '--ignore-unknown', '--log-level', 'warn', ...changed], harper);
		const reformatted: string[] = [];
		for (const [path, text] of before) {
			const after = readText(harper, path);
			if (after === text) continue;
			reformatted.push(path);
			const imported = spawnSync('git', ['cat-file', '-e', `${merge}:${path}`], { cwd: harper }).status === 0;
			if (imported && /\.[cm]?[jt]sx?$/.test(path) && normalized(after, path) !== normalized(text, path)) {
				throw new Error(`${path}: formatting changed more than whitespace and commas`);
			}
		}
		return [
			'Format what the follow-up commits changed',
			'',
			'Prettier, with the configuration each file falls under (pro/ keeps its own). The import rewrite',
			'changed some line lengths, and the moved workflows were re-serialized. For the imported scripts',
			'it reformatted, the merge script checked that only whitespace and commas changed.',
			'',
			...reformatted.map((path) => `- ${path}`),
		].join('\n');
	},
};

export const steps: Step[] = [
	rewriteImports,
	combineManifests,
	stagedBuild,
	boundaryChecks,
	scopeChecks,
	moveWorkflows,
	licensing,
	format,
];
