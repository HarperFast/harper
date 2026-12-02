// The ordinary commits on top of the merge. Each step edits the merged tree and returns its commit
// message. Steps edit by program where the input can vary between release lines and stop with an error
// when an expected anchor is missing; files they replace outright are guarded by the hash of the
// original they were written against (overlay/manifest.json).
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import ts from 'typescript';
import { mapCommand } from './proPaths.mts';
import { relocateProFile } from './relocate.mts';
import {
	droppedWorkflows,
	liveWorkflows,
	type Paths,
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
		typeof anchor === 'string'
			? text.split(anchor).length - 1
			: (text.match(new RegExp(anchor.source, anchor.flags.replace('g', '') + 'g')) ?? []).length;
	if (matches !== 1) throw new Error(`${path}: expected one match for ${anchor}, found ${matches}; port this step`);
	writeText(root, path, text.replace(anchor, replacement));
}

/** Replaces every occurrence of `anchor`, which must occur at least once. */
function editAll(root: string, path: string, anchor: string, replacement: string) {
	const text = readText(root, path);
	if (!text.includes(anchor)) throw new Error(`${path}: expected ${anchor}; port this step`);
	writeText(root, path, text.split(anchor).join(replacement));
}

function resolves(root: string, target: string) {
	const candidates = [target];
	for (const extension of ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json', '.d.ts'])
		candidates.push(target + extension);
	if (/\.[cm]?js$/.test(target)) candidates.push(target.replace(/js$/, 'ts'));
	candidates.push(join(target, 'index.ts'), join(target, 'index.js'));
	return candidates.some((candidate) => existsSync(join(root, candidate)));
}

/** harper-pro's top-level entries, which its commands and scripts named relative to its root. */
function proEntries(harper: string) {
	return new Set(
		trackedFiles(harper, 'pro/')
			.map((path) => path.split('/')[1])
			.filter((name) => name !== 'package.json' && name !== 'package-lock.json' && name !== 'package.pro.json')
	);
}

// patch-release.js drives a release across two repositories (it checks out the core submodule and tags
// both); its unit tests run it inside a fixture of that layout. It is kept as it is until the single
// release flow replaces it, a cutover step.
const twoRepositoryScripts = new Set(['pro/scripts/patch-release.js']);

const rewriteImports: Step = {
	title: "Rewrite harper-pro's paths to core and to the build",
	apply({ harper }) {
		const unresolved: string[] = [];
		let files = 0;
		let count = 0;
		for (const path of trackedFiles(harper, 'pro/')) {
			if (!/\.([cm]?[jt]s|json)$/.test(path) || twoRepositoryScripts.has(path)) continue;
			const before = readFileSync(join(harper, path), 'utf8');
			const { text, edits } = relocateProFile(before, path.slice('pro/'.length));
			if (edits.length === 0) continue;
			for (const { was, target } of edits) {
				// A relative module reference into core must name a file that exists; build output and
				// subpath imports exist only after a build.
				if (/^(dist|#)/.test(target) || /[*?{[@]/.test(target) || !/^\.\.?\//.test(was)) continue;
				if (!resolves(harper, target)) unresolved.push(`${path}: ${was} -> ${target}`);
			}
			writeFileSync(join(harper, path), text);
			files++;
			count += edits.length;
		}
		if (unresolved.length) throw new Error(`These references do not resolve in harper:\n  ${unresolved.join('\n  ')}`);
		// One build: rooted at the repository, core emits to dist/ and pro to dist/pro/.
		const tsconfig = readText(harper, 'pro/tsconfig.json');
		const outDir = /"outDir": "[^"]*"/;
		if (!outDir.test(tsconfig)) throw new Error('pro/tsconfig.json has no outDir; port this step');
		writeText(
			harper,
			'pro/tsconfig.json',
			tsconfig
				.replace(outDir, '"rootDir": "..",\n\t\t"outDir": "../dist"')
				.replace(/"@\/\*": \["[^"]*"\]/, '"@/*": ["../dist/*"]')
		);
		edit(harper, 'pro/.mocharc.json', '"unitTests/testApp/**"', '"pro/unitTests/testApp/**"');
		// The build from this checkout reports the version of the package it runs from: the repository's.
		edit(
			harper,
			'pro/integrationTests/cluster/mixedVersionRollingUpgrade.test.mjs',
			'const CURRENT_VERSION = readVersion(PACKAGE_ROOT);',
			"const CURRENT_VERSION = readVersion(join(PACKAGE_ROOT, '..'));"
		);
		// A test that spawns mocha with paths relative to the working directory, now the repository root,
		// where mocha would read harper's .mocharc.json.
		edit(
			harper,
			'pro/unitTests/replication/shardingResumeBound.test.mjs',
			"'--require', 'unitTests/unitTestSetup.cjs'",
			"'--config', 'pro/.mocharc.json', '--require', 'pro/unitTests/unitTestSetup.cjs'"
		);
		for (const file of ['pro/bin/repairDeleteEchoRuns.ts', 'pro/replication/repairDeleteEchoRuns.ts']) {
			editAll(harper, file, 'node dist/bin/repairDeleteEchoRuns.js', 'node dist/pro/bin/repairDeleteEchoRuns.js');
		}
		console.log(`rewrote ${count} references in ${files} files`);
		return [
			"Rewrite harper-pro's paths to core and to the build",
			'',
			`${count} references in ${files} files under pro/ move from harper-pro's layout to this one.`,
			'Module specifiers, require.resolve, import.meta.resolve, new URL(…, import.meta.url), triple-slash',
			'and tsconfig paths that reached core through ../core/… now name the files at the root. Paths',
			"into the build (dist/core/… and pro's dist/…) follow the one build, core at dist/ and pro at",
			'dist/pro/, including join(<a directory known relative to the file>, …) paths and the @/dist/…',
			"built-in registrations. The tests' #src/core/… and #src/… imports become #src/… and #src/pro/…",
			"through the root's imports map, in import statements and in code a test hands to node --eval.",
			'pro/tsconfig.json is rooted at the repository and emits to ../dist.',
			'',
			'pro/scripts/patch-release.js is left as it is: it drives a release across the two repositories',
			'and its tests run it in a fixture of that layout, until the single release flow replaces it.',
		].join('\n');
	},
};

const dependencyGroups = ['dependencies', 'optionalDependencies', 'devDependencies'] as const;
// harper-pro still carried two aliased fulltext engines that core had dropped (core installs earlier
// engines on demand, test:fulltext:install-previous, and asserts its checkout holds one).
const staleProDevDependencies = ['@harperfast/fulltext-previous', '@harperfast/fulltext-v07'];
// pro's npm scripts with nothing left to run: the root's lint and format cover pro/, and a prebuild
// hook would not run for pro:build.
const droppedProScripts = [
	'core:sync',
	'core:set-branch',
	'prebuild',
	'format',
	'format:write',
	'lint',
	'lint:fix',
	'lint:required',
];
const proScriptOverrides: Record<string, string> = {
	'build': 'npm run build && node build-tools/build-dist.mjs --project pro/tsconfig.json',
	'test:unit':
		"mocha --config pro/.mocharc.json --require pro/unitTests/unitTestSetup.cjs 'pro/unitTests/**/*.test.mjs'",
};
// Identity and publish declarations; proPackage.mts derives the rest from harper's manifest.
const templateFields = [
	'name',
	'productName',
	'version',
	'description',
	'keywords',
	'main',
	'bin',
	'engines',
	'homepage',
	'bugs',
	'author',
	'license',
	'dependencies',
	'optionalDependencies',
	'peerDependencies',
	'peerDependenciesMeta',
];
const proFiles = [
	'pro/replication/',
	'pro/security/',
	'pro/licensing/',
	'pro/analytics/',
	'pro/static/',
	'pro/LICENSE.md',
];
const byName = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : a > b ? 1 : 0);

const combineManifests: Step = {
	title: 'One manifest and lockfile at the root; pro keeps a package template',
	apply({ harper, original, run, git }) {
		const root = readJson(harper, 'package.json');
		const pro = readJson(harper, 'pro/package.json');
		const proOnly: Record<string, Record<string, string>> = {
			dependencies: {},
			optionalDependencies: {},
			devDependencies: {},
		};
		for (const group of dependencyGroups) {
			for (const [name, spec] of Object.entries<string>(pro[group] ?? {})) {
				const rootGroup = dependencyGroups.find((field) => name in (root[field] ?? {}));
				const rootSpec = rootGroup && root[rootGroup][name];
				const rootRuntime = rootGroup === 'dependencies' || rootGroup === 'optionalDependencies';
				if (rootSpec !== undefined && rootSpec !== spec) {
					throw new Error(`pro ${group} ${name}@${spec} differs from harper's ${rootSpec}; reconcile before merging`);
				}
				if (rootRuntime && group !== 'devDependencies' && rootGroup !== group) {
					throw new Error(`pro declares ${name} in ${group}, harper in ${rootGroup}; reconcile before merging`);
				}
				if (rootRuntime || (group === 'devDependencies' && rootSpec !== undefined)) continue;
				proOnly[group][name] = spec;
			}
		}
		for (const name of staleProDevDependencies) {
			if (!(name in proOnly.devDependencies))
				throw new Error(`pro has no devDependency ${name} to drop; port this step`);
			const grep = spawnSync(
				'git',
				['grep', '-l', '-F', name, '--', 'pro', ':!pro/package.json', ':!pro/package-lock.json'],
				{ cwd: harper, encoding: 'utf8' }
			);
			if (grep.status !== 1) throw new Error(`${name} is used by ${grep.stdout.trim() || grep.stderr}; port this step`);
			delete proOnly.devDependencies[name];
		}
		if (JSON.stringify(pro.overrides ?? {}) !== JSON.stringify(root.overrides ?? {})) {
			throw new Error('pro and harper declare different overrides; the root manifest holds one set');
		}

		const template: Record<string, unknown> = {};
		for (const field of templateFields) if (pro[field] !== undefined) template[field] = pro[field];
		template.dependencies = proOnly.dependencies;
		template.optionalDependencies = proOnly.optionalDependencies;
		template.files = proFiles;
		git(harper, 'mv', 'pro/package.json', 'pro/package.pro.json');
		writeJson(harper, 'pro/package.pro.json', template);
		rmSync(join(harper, 'pro/package-lock.json'));
		// pro's prettier configuration lived in its package.json.
		if (pro.prettier) writeJson(harper, 'pro/.prettierrc.json', pro.prettier);

		const entries = proEntries(harper);
		const kept = Object.keys(pro.scripts).filter((name) => !droppedProScripts.includes(name));
		const names = new Set(kept);
		const scripts: Record<string, string> = {};
		for (const name of kept) {
			scripts[`pro:${name}`] = proScriptOverrides[name] ?? mapCommand(pro.scripts[name], entries, names);
		}
		root.devDependencies = Object.fromEntries(
			Object.entries({
				...root.devDependencies,
				...proOnly.dependencies,
				...proOnly.optionalDependencies,
				...proOnly.devDependencies,
			}).sort(byName)
		);
		root.scripts = { ...root.scripts, ...scripts };
		writeJson(harper, 'package.json', root);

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
		run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], harper);
		writeJson(harper, 'package-lock.json', readJson(harper, 'package-lock.json'));
		return [
			'One manifest and lockfile at the root; pro keeps a package template',
			'',
			"One lockfile and one install. pro's own runtime dependencies (",
			Object.keys({ ...proOnly.dependencies, ...proOnly.optionalDependencies }).join(', ') + ')',
			"join harper's devDependencies, so harper's published dependencies do not change; its other",
			'dependencies matched harper at identical specs. The two aliased fulltext engines harper-pro still',
			'carried after core dropped them (nothing in pro/ names them) are not carried over. The root lock',
			`was seeded with ${seeded} entries from harper-pro's lock before npm re-locked it, so pro-only`,
			'packages keep their versions.',
			'',
			'pro/package.json becomes pro/package.pro.json, the @harperfast/harper-pro identity and publish',
			'declarations (pro/build-tools/proPackage.mts derives the full manifest). Left as a package.json',
			"it would make pro/ its own package scope, and pro's #src imports could not reach ../dist. Its",
			"prettier configuration moves to pro/.prettierrc.json. pro's npm scripts become the root's pro:*",
			"scripts, with their paths moved; lint and format go (the root's cover pro/), as do core:sync",
			'and core:set-branch.',
		].join('\n');
	},
};

const overlayRoot = (context: Context) => join(context.scriptDir, 'overlay');

/** Copies overlay/<group>/** into the tree. A file the overlay replaces must still be the original it
 *  was written against (overlay/manifest.json), so a release line whose copy differs stops here. */
function copyOverlay(context: Context, group: string) {
	const manifest = JSON.parse(readFileSync(join(overlayRoot(context), 'manifest.json'), 'utf8'));
	const source = join(overlayRoot(context), group);
	const files = (readdirSync(source, { recursive: true, withFileTypes: true }) as any[])
		.filter((entry) => entry.isFile())
		.map((entry) =>
			posix.relative(source.split('\\').join('/'), join(entry.parentPath, entry.name).split('\\').join('/'))
		)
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

const inPlaceBuild: Step = {
	title: 'Build, test and package pro in place',
	apply(context) {
		const { harper } = context;
		copyOverlay(context, 'build');
		remove(
			context,
			'pro/build-tools/sync-core.sh',
			'pro/build-tools/set-core-branch.sh',
			'pro/build-tools/core-sync-guard.sh',
			'pro/build-tools/companion-check.test.mjs',
			'pro/build-tools/build-studio.sh',
			'pro/unitTests/build-tools/coreSyncGuard.test.mjs'
		);

		// Core: a distribution names its entry and its configuration template; core imports neither.
		edit(
			harper,
			'utility/packageUtils.js',
			'module.exports = {\n\tpackageJson,\n',
			readFileSync(join(overlayRoot(context), 'packageUtils-hooks.js.txt'), 'utf8') +
				'\nmodule.exports = {\n\tdefaultConfigFile,\n\tdelegatedEntry,\n\tpackageJson,\n'
		);
		edit(
			harper,
			'config/configUtils.ts',
			"const DEFAULT_CONFIG_FILE_PATH = path.join(PACKAGE_ROOT, 'static', hdbTerms.HDB_DEFAULT_CONFIG_FILE);\n",
			''
		);
		editAll(
			harper,
			'config/configUtils.ts',
			'parseYamlDoc(DEFAULT_CONFIG_FILE_PATH)',
			'parseYamlDoc(defaultConfigFile())'
		);
		const configImport = /import \{([^}]*)\bPACKAGE_ROOT\b([^}]*)\} from '\.\.\/utility\/packageUtils\.js';/;
		const configUtils = readText(harper, 'config/configUtils.ts');
		if (!configImport.test(configUtils))
			throw new Error('config/configUtils.ts: no packageUtils import; port this step');
		// PACKAGE_ROOT stays imported only if something else in the file still uses it.
		const stillUsed = configUtils.replace(configImport, '').includes('PACKAGE_ROOT');
		writeText(
			harper,
			'config/configUtils.ts',
			configUtils.replace(configImport, (match) =>
				match.replace('PACKAGE_ROOT', stillUsed ? 'PACKAGE_ROOT, defaultConfigFile' : 'defaultConfigFile')
			)
		);
		edit(
			harper,
			'utility/logging/harper_logger.ts',
			"const DEFAULT_CONFIG_FILE = join(PACKAGE_ROOT, 'static', hdbTerms.HDB_DEFAULT_CONFIG_FILE);\n",
			''
		);
		edit(
			harper,
			'utility/logging/harper_logger.ts',
			'fs.readFileSync(DEFAULT_CONFIG_FILE, ',
			'fs.readFileSync(defaultConfigFile(), '
		);
		edit(
			harper,
			'utility/logging/harper_logger.ts',
			"import { PACKAGE_ROOT, loadRuntimeModule } from '../../utility/packageUtils.js';",
			"import { PACKAGE_ROOT, defaultConfigFile, loadRuntimeModule } from '../../utility/packageUtils.js';"
		);
		// Keep programmatic CLI exports while deferring the logger and the rest of core until
		// the distribution entry has selected its root. The native-addon guard must run first.
		const cli = readText(harper, 'bin/harper.ts');
		const helpersStart = cli.indexOf('/**\n * Format a CLI error');
		const commandsStart = cli.indexOf('// Load configuration before a subcommand');
		const entryStart = cli.indexOf('const entryPath =');
		if (
			helpersStart < 0 ||
			commandsStart <= helpersStart ||
			entryStart <= commandsStart ||
			!cli.slice(commandsStart, entryStart).endsWith('export { harper };\n') ||
			['bin/cli.ts', 'bin/cliOptions.ts'].some((path) => existsSync(join(harper, path)))
		) {
			throw new Error('bin/harper.ts: cannot isolate CLI commands and entry; port this step');
		}
		writeText(
			harper,
			'bin/cliOptions.ts',
			"import { SERVICE_ACTIONS_ENUM } from '../utility/hdbTerms.ts';\n\n" + cli.slice(helpersStart, commandsStart)
		);
		writeText(harper, 'bin/cli.ts', cli.slice(0, helpersStart) + cli.slice(commandsStart, entryStart));
		edit(
			harper,
			'bin/cli.ts',
			'packageJson, PRODUCT_NAME, RUNTIME_SRC_ROOT, RUNTIME_FILE_EXT',
			'packageJson, PRODUCT_NAME'
		);
		edit(
			harper,
			'bin/cli.ts',
			"import { help } from './help.ts';",
			"import { help } from './help.ts';\nimport { wantsTopLevelHelp } from './cliOptions.ts';"
		);
		const entry = readText(overlayRoot(context), 'harper-entry.ts.txt');
		writeText(harper, 'bin/harper.ts', entry + '\n' + cli.slice(entryStart));
		edit(
			harper,
			'bin/harper.ts',
			'if (isEntry) {\n\tharper()',
			'const distributionEntry = delegatedEntry();\nif (isEntry || distributionEntry) {\n\tlaunch(distributionEntry)'
		);
		edit(harper, 'pro/bin/harper.js', "require('../../bin/harper')", "require('../../bin/cli')");
		edit(
			harper,
			'pro/bin/harper.js',
			/^process\.env\.HARPER_BUILTIN_COMPONENTS =\n\t\(process\.env\.HARPER_BUILTIN_COMPONENTS[^\n]+\n\t('[^'\n]+');$/m,
			readText(overlayRoot(context), 'pro-builtins.js.txt').trimEnd()
		);
		for (const test of ['fixtures/startupDependencies.cjs', 'bin/builtinComponentsHaveDefaultConfig.test.mjs']) {
			edit(
				harper,
				`pro/unitTests/${test}`,
				String.raw`/HARPER_BUILTIN_COMPONENTS\s*=[\s\S]*?'([\w.@/=,-]+)';/`,
				String.raw`/const proBuiltIns\s*=\s*'([\w.@/=,-]+)';/`
			);
		}
		edit(
			harper,
			'pro/unitTests/bin/builtinComponentsHaveDefaultConfig.test.mjs',
			/\t\/\/ Matches the single-quoted[^\n]+\n\t\/\/ assigned to HARPER_BUILTIN_COMPONENTS[^\n]+\n\t\/\/ process-level side effects[^\n]+/,
			'\t// Reading the registration literal avoids triggering Harper startup in the test process.'
		);
		edit(
			harper,
			'pro/unitTests/bin/builtinComponentsHaveDefaultConfig.test.mjs',
			'Could not find the HARPER_BUILTIN_COMPONENTS string literal in bin/harper.js',
			'Could not find the Pro registration string in bin/harper.js'
		);
		const runtimeTests = 'unitTests/server/threads/typestrip-runtime.test.mjs';
		edit(harper, runtimeTests, "runtimeUrl('bin/harper')", "runtimeUrl('bin/cli')");
		edit(harper, runtimeTests, '}bin/harper.${mode', '}bin/cli.${mode');
		edit(
			harper,
			'server/threads/DESIGN.md',
			'(`bin/harper.ts`, before `bin/run.ts` loads',
			'(`bin/cli.ts`, before `bin/run.ts` loads'
		);
		const consumeKey = "require('../security/custodyState.js').consumeInjectedKeyMaterial();";
		edit(
			harper,
			'pro/bin/harper.js',
			consumeKey,
			consumeKey +
				"\nif (!require('../../utility/packageUtils.js').packageJson.harper?.defaultConfig) {\n\tprocess.env.HARPER_DEFAULT_CONFIG_FILE ||= '@/pro/static/defaultConfig.yaml';\n}"
		);

		// The bundler copies each bundled package through the package directory's node_modules link.
		edit(
			harper,
			'build-tools/bundleDependencies.ts',
			'\t\tconst original = join(source, key);\n',
			'\t\tconst original = realpathSync(join(source, key));\n'
		);
		edit(
			harper,
			'build-tools/DESIGN.md',
			'Neither is present in core’s lock, so these exclusions do not change core’s bundle.',
			'Both are in the one lock now, as root devDependencies (pro’s dependencies are installed with harper’s), never harper dependencies, so these exclusions do not change core’s bundle.'
		);
		// sync-core.sh used to fold core's devDependency specs into pro's production entries;
		// proPackage.mts does that now, and proPackage.test.mjs tests it.
		const bundleTest = 'pro/unitTests/build-tools/bundleDependencies.test.mjs';
		const text = readText(harper, bundleTest);
		const start = text.indexOf("\n\tdescribe('sync-core', () => {");
		const close = text.indexOf('\n\t});', start + 1);
		const end = close + '\n\t});'.length;
		if (start < 0 || close < 0 || text.slice(start + 1, close).includes('\n\tdescribe(')) {
			throw new Error(`${bundleTest}: could not isolate the sync-core block; port this step`);
		}
		writeText(harper, bundleTest, text.slice(0, start) + text.slice(end));
		// The pro manifest and lock are derived now (proPackage.mts); the tests read those.
		edit(
			harper,
			bundleTest,
			"import { bundlePlan } from '../../../build-tools/bundleDependencies.ts';\n",
			"import { bundlePlan } from '../../../build-tools/bundleDependencies.ts';\nimport { lock as proLock, manifest as proManifest } from '../../build-tools/proPackage.mts';\n"
		);
		edit(
			harper,
			bundleTest,
			"const lockFile = join(root, 'package-lock.json');\nconst readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));\n",
			''
		);
		edit(harper, bundleTest, 'mkdirSync, mkdtempSync, readFileSync, rmSync', 'mkdirSync, mkdtempSync, rmSync');
		edit(
			harper,
			bundleTest,
			"\t\tlock = readJson(lockFile);\n\t\tmanifest = readJson(join(root, 'package.json'));\n",
			'\t\tlock = proLock();\n\t\tmanifest = proManifest();\n'
		);
		edit(
			harper,
			bundleTest,
			"\t\t\tdirectory = mkdtempSync(join(tmpdir(), 'harper-pro-bundle-'));\n",
			"\t\t\tdirectory = mkdtempSync(join(tmpdir(), 'harper-pro-bundle-'));\n\t\t\twriteFileSync(join(directory, 'package-lock.json'), JSON.stringify(proLock()));\n"
		);
		edit(harper, bundleTest, "'check', release, lockFile]", "'check', release, join(directory, 'package-lock.json')]");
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
			'`proPackage.mts` drops a shipped package from the manifest’s devDependencies; `unitTests/build-tools/bundleDependencies.test.mjs` and `proPackage.test.mjs` check the manifest and lock.'
		);
		replaceSection(
			harper,
			'pro/build-tools/DESIGN.md',
			'## A core sync warns',
			readFileSync(join(overlayRoot(context), 'build-design.md'), 'utf8')
		);
		return [
			'Build, test and package pro in place',
			'',
			"One build from the repository root: harper's, then pro/tsconfig.json, rooted at the repository,",
			"which emits core to dist/ and pro to dist/pro/. pro's tests run from the root against that tree",
			'(npm run pro:test:unit, pro:test:integration:*). pro/build-tools/build-pro.sh installs once,',
			"builds, and packs @harperfast/harper-pro from harper's files plus pro's, under the manifest",
			'pro/build-tools/proPackage.mts derives from pro/package.pro.json and the root manifest.',
			'',
			"The package keeps its contract: main and bin are dist/bin/harper.js, and exports['.'] is core's",
			"index. dist/bin/harper.js selects the distribution before importing core's CLI in bin/cli.ts.",
			"Pro's manifest names dist/pro/bin/harper.js. Its main starts Pro whether run or loaded by path.",
			"A service or container that recorded dist/bin/harper.js still starts Harper with pro's built-in",
			'components. Core imports nothing from pro; the manifest is data, like the HARPER_BUILTIN_COMPONENTS',
			'registrations. pro ships its own configuration template; core now reads its path from the',
			'manifest (harper.defaultConfig), which holds from the first module load, or from',
			"HARPER_DEFAULT_CONFIG_FILE, which pro's entry sets for runs from the checkout, where it read",
			'static/defaultConfig.yaml.',
			'',
			"sync-core.sh, set-core-branch.sh, core-sync-guard.sh, companion-check.test.mjs and pro's",
			"build-studio.sh (harper's runs the same build) go, with their tests.",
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
		// A checkout that has run pro:build holds dist/pro/; a plain `npm pack` of it must still leave it out.
		const dist = manifest.files.indexOf('dist');
		if (dist < 0) throw new Error("package.json files has no 'dist'; port this step");
		manifest.files.splice(dist + 1, 0, '!dist/pro');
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
			'specifiers (static, type-only, dynamic, require, require.resolve, import.meta.resolve), new',
			'URL(…, import.meta.url), triple-slash paths, @harperfast/harper-pro and its subpaths, tsconfig',
			"paths and globs that reach pro/, the root manifest's entry points and dependencies, a string",
			"naming pro's build output (dist/pro/…), and an @/pro/… built-in registration made outside pro/.",
			'Core reaches pro only through data a distribution supplies at run time: the entry its manifest',
			'names, and the HARPER_BUILTIN_COMPONENTS registrations its entry makes.',
			'',
			'build-tools/check-harper-pack.mts fails if the harper package would contain a file from pro/ or',
			'dist/pro/: on npm pack --dry-run in the lint workflow, and on the extracted archive in build.sh.',
		].join('\n');
	},
};

const scopeChecks: Step = {
	title: "Keep harper's repository-wide checks to harper's tree",
	apply({ harper }) {
		edit(
			harper,
			'build-tools/check-design-docs.mjs',
			"const SKIP = new Set(['node_modules', 'dist', '.git', '.claude', 'fixtures']);\n",
			"const SKIP = new Set(['node_modules', 'dist', '.git', '.claude', 'fixtures']);\n// pro/ keeps its own index (pro/DESIGN.md) and budgets.\nconst TOP_SKIP = new Set(['pro']);\n"
		);
		edit(
			harper,
			'build-tools/check-design-docs.mjs',
			'if (!SKIP.has(entry.name)) walk(file);',
			'if (!SKIP.has(entry.name) && !TOP_SKIP.has(file)) walk(file);'
		);
		edit(
			harper,
			'unitTests/utility/watchPath.test.js',
			"\t\t\t'integrationTests',\n",
			"\t\t\t'integrationTests',\n\t\t\t'pro',\n"
		);
		return [
			"Keep harper's repository-wide checks to harper's tree",
			'',
			'check-design-docs.mjs skips pro/, which keeps its own design-doc index (pro/DESIGN.md) and',
			"links in harper-pro's terms; watchPath.test.js audits harper's watch sites, not pro's.",
		].join('\n');
	},
};

const moveWorkflows: Step = {
	title: "Move harper-pro's workflows into .github/workflows",
	apply(context) {
		const { harper } = context;
		const paths: Paths = {
			proEntries: proEntries(harper),
			proScripts: new Set(
				Object.keys(readJson(harper, 'package.json').scripts)
					.filter((name) => name.startsWith('pro:'))
					.map((name) => name.slice('pro:'.length))
			),
		};
		const moved: string[] = [];
		const dropped: string[] = [];
		const kept: string[] = [];
		// A concurrency group harper's workflows already use would let one cancel the other on the
		// same pull request (pro's docs build and harper's share `docs-<number>`).
		const groupLine = /^(\s*group:\s*)(.+)$/gm;
		const harperGroups = new Set(
			trackedFiles(harper, '.github/workflows/').flatMap((path) =>
				[...readText(harper, path).matchAll(groupLine)].map((match) => match[2].trim())
			)
		);
		const ownGroups = (source: string) =>
			source.replace(groupLine, (line, lead, group) =>
				harperGroups.has(group.trim()) && !group.includes('github.workflow') ? `${lead}pro-${group}` : line
			);
		for (const path of trackedFiles(harper, 'pro/.github/workflows/')) {
			const name = posix.basename(path);
			const text = readText(harper, path);
			const transform = (source: string) =>
				ownGroups(specialWorkflows[name] ? specialWorkflows[name](source) : transformWorkflow(source, name, paths));
			if (name in droppedWorkflows) {
				context.git(harper, 'rm', '--quiet', path);
				dropped.push(`- ${name}: ${droppedWorkflows[name]}`);
			} else if (releaseWorkflows.has(name)) {
				writeText(harper, path, transform(text));
				kept.push(`- ${name}`);
			} else if (liveWorkflows.has(name)) {
				const target = `.github/workflows/pro-${name}`;
				if (existsSync(join(harper, target))) throw new Error(`${target} already exists`);
				const workflow = transform(text).replaceAll(
					/pro\/\.github\/scripts\/(retry\.sh|check-free-disk\.sh)\b/g,
					'.github/scripts/$1'
				);
				if (workflow.includes('pro/.github/scripts/'))
					throw new Error(`${name}: unmapped Pro workflow helper; port this step`);
				writeText(harper, target, workflow);
				context.git(harper, 'rm', '--quiet', path);
				moved.push(target);
			} else {
				// Fail closed: a workflow nobody classified could publish, tag or announce.
				throw new Error(`pro/.github/workflows/${name} is not classified as live, release or dropped; port this step`);
			}
		}
		for (const name of [...liveWorkflows, ...releaseWorkflows]) {
			const present = [`.github/workflows/pro-${name}`, `pro/.github/workflows/${name}`].some((path) =>
				existsSync(join(harper, path))
			);
			if (!present) throw new Error(`pro has no ${name}; port this step`);
		}
		// It tests the cherry-pick-patch.yml dropped above.
		remove(context, 'pro/unitTests/github/cherryPickPatch.test.mjs');
		for (const dockerfile of ['pro/Dockerfile', 'pro/Dockerfile-gpu', 'pro/Dockerfile-openshift']) {
			writeText(harper, dockerfile, transformDockerfile(readText(harper, dockerfile), dockerfile));
		}
		return [
			"Move harper-pro's workflows into .github/workflows",
			'',
			`${moved.length} workflows move to .github/workflows/pro-*: the CI that runs on pull requests and`,
			'schedules. Their steps run from the repository root, as before, with the paths they name moved',
			"(pro's files under pro/, core's at the root, the build at dist/ and dist/pro/) and pro's npm",
			'scripts called as the root\'s pro:* scripts. Workflow and job names gain a "Pro" prefix so their',
			"checks cannot collide with harper's required-check names; submodule checkouts go. The",
			'Dockerfiles build from the repository root: npm run pro:package.',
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

const proReview: Step = {
	title: 'Apply Pro review ownership and CI checks from the repository root',
	apply(context) {
		const { harper } = context;
		const append = (file: string, lines: string[]) =>
			writeText(harper, file, readText(harper, file).trimEnd() + '\n\n' + lines.join('\n') + '\n');
		const rules = (file: string) =>
			readText(harper, file)
				.split('\n')
				.map((line) => line.trim())
				.filter((line) => line && !line.startsWith('#'));

		// Preserve root ownership on the shared lock. The Pro publish manifest has its own path.
		const ownerPaths: Record<string, string[]> = {
			'*': ['/pro/'],
			'/package.json': ['/pro/package.pro.json'],
			'/package-lock.json': [],
			'/.github/': [
				'/pro/.github/',
				'/.github/workflows/pro-*',
				'/.github/scripts/retry.sh',
				'/.github/scripts/check-free-disk.sh',
			],
		};
		const owners = rules('pro/.github/CODEOWNERS').flatMap((line) => {
			const [glob, ...users] = line.split(/\s+/);
			if (!users.length || (glob !== '*' && !glob.startsWith('/')))
				throw new Error(`Unmapped Pro CODEOWNERS rule: ${line}; port this step`);
			return (ownerPaths[glob] ?? ['/pro' + glob]).map((pattern) => [pattern, ...users].join(' '));
		});
		append('.github/CODEOWNERS', ['# Harper Pro', ...owners]);
		append('.github/review-surfaces', [
			'# Harper Pro',
			'sensitive  bin/harper.ts',
			'sensitive  bin/cliOptions.ts',
			...rules('pro/.github/review-surfaces').map((line) => {
				const match = /^(critical|sensitive|hot|ordinary)\s+(\S+)$/.exec(line);
				if (!match) throw new Error(`Unknown Pro review surface: ${line}; port this step`);
				return match[1] + '  pro/' + match[2];
			}),
		]);
		const glossary = new Map(rules('.github/glossary').map((line) => [line.split(':')[0], line]));
		const additions = rules('pro/.github/glossary').filter((line) => {
			const term = line.split(':')[0];
			const existing = glossary.get(term);
			if (existing && existing !== line)
				throw new Error(`Conflicting glossary definitions for ${term}; port this step`);
			return !existing;
		});
		append('.github/glossary', ['# Harper Pro', ...additions]);
		append('.github/review-checks.md', [
			'## Harper Pro',
			'',
			'Pro-only features and their reference pages belong under `pro/`. A Pro change can use core internals. Run `npm run pro:build` before `npm run pro:test:unit`. Integration suites run via the root `pro:test:integration:*` scripts.',
			'',
			'Check the core import boundary with `npm run check:pro-boundary` and the built core package with `npm run check:harper-pack`.',
		]);
		for (const file of ['retry.sh', 'check-free-disk.sh']) {
			const target = '.github/scripts/' + file;
			if (existsSync(join(harper, target))) throw new Error(`${target} already exists; port this step`);
			context.git(harper, 'mv', 'pro/' + target, target);
		}
		for (const file of ['apply-picks.sh', 'upsert-sticky-comment.js']) {
			if (readText(harper, 'pro/.github/scripts/' + file) !== readText(harper, '.github/scripts/' + file))
				throw new Error(`Pro's ${file} differs; port this step`);
		}
		const remainingScripts = trackedFiles(harper, 'pro/.github/scripts');
		if (
			remainingScripts.some(
				(file) => !['apply-picks.sh', 'change-landed.sh', 'upsert-sticky-comment.js'].includes(posix.basename(file))
			)
		) {
			throw new Error('Unclassified Pro workflow helper; port this step');
		}
		// The dropped Pro cherry-pick workflow was the only caller of its three-argument change-landed.sh.
		remove(
			context,
			'pro/.github/scripts/change-landed.sh',
			'pro/.github/scripts/apply-picks.sh',
			'pro/.github/scripts/upsert-sticky-comment.js',
			...['CODEOWNERS', 'glossary', 'review-surfaces', 'review-checks.md', 'DESIGN.md'].map(
				(name) => 'pro/.github/' + name
			)
		);
		edit(
			harper,
			'.github/workflows/pro-unit-tests.yaml',
			'        run: npm run pro:build\n',
			'        run: npm run pro:build\n\n      - name: Check the core package after building Pro\n        run: npm run check:harper-pack\n\n      - name: Install the published rootpath reference\n        if: matrix.node-version == 24\n        run: |\n          npm install --prefix "$RUNNER_TEMP/pro-reference" --ignore-scripts --no-audit --no-fund @harperfast/harper-pro@5.4.2\n          echo "HARPER_ROOTPATH_REFERENCE=$RUNNER_TEMP/pro-reference/node_modules/@harperfast/harper-pro" >> "$GITHUB_ENV"\n'
		);
		return this.title;
	},
};

const releaseGuards: Step = {
	title: 'Hold Pro backports to core-only branches and releases from merged branches',
	apply(context) {
		const { harper } = context;
		copyOverlay(context, 'release');

		const pick = '.github/workflows/cherry-pick-patch.yml';
		const stash = '          cp .github/scripts/apply-picks.sh "$RUNNER_TEMP/apply-picks.sh"';
		edit(harper, pick, stash, stash + '\n          cp .github/scripts/check-pro-backport.sh "$RUNNER_TEMP/"');
		const checkout = '          # ── Create / reset cherry-pick branch off release branch';
		edit(
			harper,
			pick,
			checkout,
			'          "$RUNNER_TEMP/check-pro-backport.sh" "$RELEASE_BRANCH" "$PICK_SHAS" "$CHANGE_BASE" "$CHANGE_HEAD"\n\n' +
				checkout
		);
		const retry = '            if [ "$ATTEMPT" -gt 1 ]; then';
		edit(
			harper,
			pick,
			retry,
			'            "$RUNNER_TEMP/check-pro-backport.sh" "$RELEASE_BRANCH" "$PICK_SHAS"\n' + retry
		);

		// An npm dispatch names the release tag independently of the branch running the workflow.
		const publications: [string, string[], string][] = [
			['create-release.yaml', ['create-release'], 'ref: ${{ github.sha }}\n      existing-tag: ${{ inputs.version }}'],
			[
				'publish-npm.yaml',
				['publish-harper-npm-package', 'publish-harperfast-npm-package'],
				"ref: ${{ format('refs/tags/{0}', github.event.release.tag_name || inputs.tag_name) }}",
			],
			['publish-docker.yaml', ['build'], 'ref: ${{ github.sha }}'],
			['notify-release-published.yaml', ['notify-slack'], 'ref: ${{ github.sha }}'],
		];
		for (const [name, jobs, inputs] of publications) {
			const workflow = '.github/workflows/' + name;
			edit(
				harper,
				workflow,
				'\njobs:\n',
				'\njobs:\n  check-release-layout:\n    uses: ./.github/workflows/check-release-layout.yml\n    with:\n      ' +
					inputs +
					'\n\n'
			);
			for (const job of jobs) {
				const anchor = '\n  ' + job + ':\n';
				edit(harper, workflow, anchor, anchor + '    needs: check-release-layout\n');
			}
		}
		// For a manual release whose tag does not exist yet, create it at the tree just checked and built.
		const tagName = '          tag_name: ${{ steps.tag-version.outputs.tagVersion }}';
		edit(
			harper,
			'.github/workflows/create-release.yaml',
			tagName,
			tagName + '\n          target_commitish: ${{ github.sha }}'
		);
		return this.title;
	},
};

const contributorDocs: Step = {
	title: 'Document core and Pro development in one checkout',
	apply(context) {
		const { harper } = context;
		copyOverlay(context, 'contributors');
		replaceSection(harper, 'AGENTS.md', '## Git / Worktree Setup', '');
		edit(
			harper,
			'AGENTS.md',
			/This directory is the open-source core[^\n]+/,
			'The Apache-2.0 core is published as `harper`. The enterprise distribution shares this checkout and adds the Elastic-2.0 code in [pro/](pro/AGENTS.md).'
		);
		edit(
			harper,
			'CLAUDE.md',
			'@AGENTS.md',
			'@AGENTS.md\n\nFor Pro changes, also read [pro/AGENTS.md](pro/AGENTS.md). Build from the root with `npm run pro:build`, then run the import and package checks in the root guide.'
		);
		edit(harper, 'pro/CLAUDE.md', '@AGENTS.md', '@../AGENTS.md\n@AGENTS.md');
		edit(
			harper,
			'CONTRIBUTING.md',
			'## Repository Structure',
			'## Harper Pro\n\nCore is Apache-2.0. The [Pro contribution policy](pro/CONTRIBUTING.md) applies to the Elastic-2.0 sources in `pro/`. Run `npm run pro:build` and `npm run pro:test:unit` from the repository root. Run `npm run check:pro-boundary` to check imports and `npm run check:harper-pack` after the Pro build to check the core package.\n\n## Repository Structure'
		);
		edit(
			harper,
			'pro/AGENTS.md',
			/^[\s\S]+?(?=## Repository map\n)/,
			readText(overlayRoot(context), 'pro-development.md') + '\n'
		);
		edit(
			harper,
			'pro/AGENTS.md',
			/^### Pro non-source[\s\S]*?(?=## Pro-specific conventions)/m,
			'### Pro build and assets\n\n- `build-tools/proPackage.mts` derives the Pro manifest and lock. `build-tools/build-pro.sh` produces the Pro tarball.\n- `static/defaultConfig.yaml` is the Pro configuration template.\n\n'
		);
		edit(harper, 'pro/AGENTS.md', /- \*\*Submodule pointer\*\*:[^\n]+\n/, '');
		edit(
			harper,
			'pro/AGENTS.md',
			'See `CONTRIBUTING.md` for the patch-release workflow.',
			'See [CONTRIBUTING.md](CONTRIBUTING.md) for backports.'
		);
		edit(
			harper,
			'pro/AGENTS.md',
			'Pro design-note index, including the release verification invariant.',
			'Pro design-note index.'
		);
		edit(
			harper,
			'pro/AGENTS.md',
			'patch release procedure; package-lock merge driver setup.',
			'contribution and backport policy.'
		);
		edit(harper, 'pro/AGENTS.md', 'npm run test:unit', 'npm run pro:test:unit');
		edit(
			harper,
			'pro/AGENTS.md',
			'Core PKI lives in `core/security/`',
			'Core PKI lives in [the root security directory](../security/)'
		);
		for (const heading of [
			'A release cherry-pick skips',
			'A core sync warns',
			'A marker-free PR',
			'Release backport verification',
			'Release-candidate CI gate',
		]) {
			edit(harper, 'pro/DESIGN.md', new RegExp('- \\[' + heading + '[^\\n]*\\n'), '');
		}
		edit(harper, 'pro/DESIGN.md', 'why `npm run build`', 'why `npm run pro:build`');
		replaceSection(
			harper,
			'pro/build-tools/DESIGN.md',
			'## Production dist emit',
			'## Production dist emit\n\n`npm run pro:build` compiles core, then compiles `pro/tsconfig.json` into `dist/pro/` with the same [production emitter](../../build-tools/DESIGN.md#emitted-dist-js-is-comment-free-and-latin-1-build-toolsbuild-distmjs). Pro extends the root compiler settings. Its packaging script stops if either build fails.\n'
		);
		edit(
			harper,
			'pro/benchmarks/memory-curve/README.md',
			'including the `core` submodule',
			'from source. The cloud launcher still requires porting its source archive and server setup paths to this layout'
		);
		edit(
			harper,
			'pro/benchmarks/ycsb/README.md',
			'# build the Pro distribution (dist/bin/harper.js)',
			'# build the checkout entry at dist/pro/bin/harper.js'
		);
		edit(harper, 'pro/smokeTests/README.md', 'running `dist/bin/harper.js`', 'running `dist/pro/bin/harper.js`');
		edit(harper, 'docs/README.md', 'from the other repo', 'from the other product');
		for (const path of ['pro/benchmarks/ycsb/README.md', 'pro/benchmarks/memory-curve/README.md']) {
			editAll(harper, path, 'node benchmarks/', 'node pro/benchmarks/');
		}
		edit(
			harper,
			'docs/README.md',
			'from `docs/` in [HarperFast/harper-pro](https://github.com/HarperFast/harper-pro)',
			'from [`pro/docs/`](../pro/docs/)'
		);
		edit(harper, 'docs/README.md', '## Which repo a page belongs in', '## Where a page belongs');
		edit(
			harper,
			'docs/README.md',
			/Each page lives in the repo[^\n]+renders it:/,
			'Core pages live in `docs/reference/` and Pro pages in `pro/docs/reference/`. A path provided by both directories fails the site build. A core page can render a Pro partial named `_pro-<topic>.md` at the matching relative path:'
		);
		replaceSection(
			harper,
			'docs/README.md',
			'## Previewing',
			'## Previewing\n\nFrom a sibling HarperFast/documentation checkout, install dependencies with `npm ci` and select both directories from the same checkout.\n\n```bash\nHARPER_DOCS_PATH=../harper HARPER_PRO_DOCS_PATH=../harper/pro npm run dev\n```\n\nUse `npm run build` with the same variables to check links as CI does. The `docs-preview` label requests a deployed preview from HarperFast/documentation. Until that site switches its Pro source to the merged checkout, use the local build or CI artifact to review changes to Pro pages.\n'
		);
		replaceSection(
			harper,
			'docs/README.md',
			'## When docs publish',
			'## When docs publish\n\nChanges to release documentation belong on the release line they describe. Commit related core pages and Pro partials together. For stable versions still published from Harper Pro, corrections to live pages follow the site guide’s `docs/<release>-<n>` tag procedure for that release. The documentation site controls deployment and its published release selection. See [the site publishing guide](https://github.com/HarperFast/documentation/blob/main/CONTRIBUTING.md#reference-and-release-notes-content).\n'
		);
		edit(
			harper,
			'.github/workflows/docs.yaml',
			'HARPER_PRO_DOCS_REF: ${{ github.base_ref }}',
			'HARPER_PRO_DOCS_PATH: ${{ github.workspace }}/harper/pro'
		);
		edit(
			harper,
			'.github/workflows/pro-docs.yaml',
			/ Core\n# docs come from this PR[^\n]*\n# needs the core bump that brings it\./,
			''
		);
		const proScripts = readJson(harper, 'package.json').scripts;
		for (const file of trackedFiles(harper, 'pro/*.md', 'sqlEngine/PLAN.md')) {
			if (!existsSync(join(harper, file))) continue;
			const text = readText(harper, file);
			// Links stay relative to their page. Inline source paths are relative to the repository.
			const mapped = text
				.replace(/\]\(((?:\.\.\/)*)core\//g, ']($1../')
				.replaceAll('/home/kzyp/dev/harper-pro/core/', '')
				.replaceAll('/home/kzyp/dev/harper-pro/integrationTests/', 'pro/integrationTests/')
				.replaceAll('from `/home/kzyp/dev/harper-pro/`', 'from the repository root')
				.replaceAll('/home/kzyp/dev/harper-pro/config/', 'config/')
				.replace(/\bnpm run ([\w:-]+)/g, (match, name) =>
					file.startsWith('pro/') && !file.startsWith('pro/docs/') && proScripts['pro:' + name]
						? 'npm run pro:' + name
						: match
				)
				.replaceAll(
					'npm run pro:test:integration -- integrationTests/',
					'npm run pro:test:integration -- pro/integrationTests/'
				)
				.replace(/(?<=[`\[])core\/(?=[\w.-])/g, '');
			if (mapped !== text) writeText(harper, file, mapped);
		}
		return this.title;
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
				"- **`pro/`** — Harper Pro (Elastic-2.0): replication, certificate and key custody, licensing, analytics, clone-node, WAF, with their tests, benchmarks, docs and build tools. Run pro commands from the repository root. Nothing outside `pro/` may import from it (`npm run check:pro-boundary`). After a pro build, `npm run check:harper-pack` verifies that the harper tarball excludes pro. Core reaches pro only through data a distribution supplies (its manifest's `harper.entry`, and the `HARPER_BUILTIN_COMPONENTS` registrations `pro/bin/harper.js` makes). One build emits core to `dist/` and pro to `dist/pro/`; pro's scripts are the root's `pro:*` scripts (`pro:build`, `pro:typecheck`, `pro:test:unit`, `pro:test:integration:cluster`, `pro:package`). **See [pro/build-tools/DESIGN.md](pro/build-tools/DESIGN.md)** and [pro/AGENTS.md](pro/AGENTS.md).",
				'',
				'### Non-source',
				'',
			].join('\n')
		);
		return [
			'State which directories are under which license',
			'',
			'The root LICENSE stays Apache-2.0, unchanged; pro/LICENSE.md, merged with harper-pro, carries the',
			"Elastic License 2.0. README's License section now says which directories each covers and that",
			'the boundary is checked. AGENTS.md describes the merged layout.',
		].join('\n');
	},
};

/** A script as the TypeScript printer reprints it, without comments, trailing commas or layout, so a
 *  reformatting that only rewraps lines compares equal. */
function normalized(text: string, fileName: string) {
	const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
	return (
		ts
			.createPrinter({ removeComments: true })
			.printFile(source)
			.replace(/,(\s*[\]})])/g, '$1')
			.replace(/\s+/g, ' ')
			// The printer keeps a literal's line breaks, which come out as a space inside its brackets.
			.replace(/ ?([[\](){}]) ?/g, '$1')
	);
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
			'Prettier, with the configuration each file falls under (pro/ keeps its own). The path rewrite',
			'changed some line lengths, and the moved workflows were re-serialized. For the imported scripts',
			'it reformatted, the merge script checked that only whitespace and commas changed.',
			'',
			...reformatted.map((path) => `- ${path}`),
		].join('\n');
	},
};

/** The release-notes directory of the release this branch builds: a `vX.Y` branch's own minor, else (main)
 *  the highest-numbered minor, both under the newest codename. A release branch already holds the next
 *  minor's directory when it was cut after that directory was created. */
function releaseNotesDirectory(root: string, notes: string, branch: string) {
	const codenames = readdirSync(join(root, notes))
		.filter((name) => /^v\d+-/.test(name))
		.sort();
	const codename = codenames.at(-1);
	if (!codename) throw new Error(`${notes} has no release-notes codename; port this step`);
	const minors = readdirSync(join(root, notes, codename))
		.filter((name) => /^\d+\.\d+$/.test(name))
		.sort((a, b) => {
			const [aMajor, aMinor] = a.split('.').map(Number);
			const [bMajor, bMinor] = b.split('.').map(Number);
			return aMajor - bMajor || aMinor - bMinor;
		});
	const line = /^v(\d+\.\d+)$/.exec(branch)?.[1];
	const minor = line ?? minors.at(-1);
	if (!minor || !minors.includes(minor)) {
		throw new Error(`${notes}/${codename} has no ${minor ?? 'minor'} directory; port this step`);
	}
	return posix.join(notes, codename, minor);
}

const upgradeNotes: Step = {
	title: 'Tell operators to stop Harper Pro before upgrading it in place',
	apply(context) {
		const { harper } = context;
		const overlay = overlayRoot(context);
		const directory = releaseNotesDirectory(harper, 'pro/docs/release-notes', context.branch);
		const fragment = posix.join(directory, 'stop-harper-pro-before-upgrading-it-in-place.md');
		if (existsSync(join(harper, fragment))) throw new Error(`${fragment} exists; port this step`);
		writeText(harper, fragment, readFileSync(join(overlay, 'upgrade-note.md'), 'utf8'));
		// The section leads the release's notes, as it does in 5.4.
		const index = posix.join(directory.replace(/^pro\//, ''), '_index.md');
		if (existsSync(join(harper, index)) && !readText(harper, index).includes("- 'Upgrade Notes'")) {
			edit(harper, index, /\nsections:\n/, "\nsections:\n  - 'Upgrade Notes'\n");
		}
		edit(
			harper,
			'pro/README.md',
			'\n## Contributing',
			'\n' + readFileSync(join(overlay, 'upgrade-readme.md'), 'utf8') + '\n## Contributing'
		);
		return [
			'Tell operators to stop Harper Pro before upgrading it in place',
			'',
			`${fragment} (Upgrade Notes) and pro/README.md, the package's README, say to`,
			'stop a node before installing the new package over a release whose package still has',
			'dist/core/, or to start it with a plain start afterwards. A running node of the earlier',
			'release that is asked to restart after the install loads files from the old locations,',
			"logs Cannot find module '.../dist/core/...' and exits; a plain start recovers it. The text",
			'names no release, so the same note serves 5.5 and the first merged 5.4 patch, whose',
			'GitHub release notes should carry it too.',
		].join('\n');
	},
};

export const steps: Step[] = [
	rewriteImports,
	combineManifests,
	inPlaceBuild,
	boundaryChecks,
	scopeChecks,
	moveWorkflows,
	licensing,
	proReview,
	releaseGuards,
	contributorDocs,
	upgradeNotes,
	format,
];
