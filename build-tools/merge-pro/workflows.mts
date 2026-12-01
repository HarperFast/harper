// Moves harper-pro's workflows into .github/workflows as pro-*.y*ml. Each job keeps its steps; what
// changes is where they run. In a job that checks out the repository and installs, every step up to the
// last install runs at the root (one install), a "Stage" step follows, and the remaining steps run in
// pro-stage/, where pro's paths (core/… included) mean what they meant in harper-pro. A job that checks
// out but never installs cannot stage (the stage tool needs the root install); it runs in pro/.
import { type Document, isMap, isScalar, isSeq, parseDocument, type YAMLMap, type YAMLSeq } from 'yaml';

const STAGE = 'pro-stage';

/** Dropped rather than moved, with the reason recorded in the commit message. */
export const droppedWorkflows: Record<string, string> = {
	'sync-core.yaml': 'there is no core submodule to sync',
	'companion-check.yaml': 'there are no companion PRs between the two repositories',
	'cherry-pick-patch.yml': "harper's cherry-pick-patch.yml cherry-picks every PR, pro/ included",
	'review-coverage.yml': "harper's review-coverage.yml covers every PR, pro/ included",
	'docs-preview.yaml': "harper's docs-preview.yaml answers the same docs-preview label on every PR",
	'lint-code.yaml':
		"harper's lint and format workflows cover pro/ (oxlint reads pro/.oxlintrc.json for pro/; prettier reads pro/package.json's config)",
};

/** Release-path workflows stay in pro/.github/workflows, where Actions does not run them, rewritten in
 *  place for the repository root. Each reacts to the same tag or release event as harper's own release
 *  workflows; running them needs one release flow that builds and attaches both archives, which is a
 *  cutover decision. */
export const releaseWorkflows = new Set([
	'create-release.yaml',
	'publish-npm.yaml',
	'publish-docker.yaml',
	'publish-docs.yaml',
	'notify-release-published.yaml',
	'publish-node-pc-image.yaml',
	'check-node-pc-image-drift.yaml',
]);

/** Moved to .github/workflows and live: what shows the merged tree builds, tests and packages pro. */
export const liveWorkflows = new Set([
	'component-stress-tests.yaml',
	'docs.yaml',
	'integration-tests.yaml',
	'npm-package.yaml',
	'smoke-tests.yaml',
	'stress-large-data.yaml',
	'stress-tests.yaml',
	'typecheck.yaml',
	'unit-tests.yaml',
	'ycsb-cluster-nightly.yml',
	'ycsb-single-node.yml',
]);

const installCommand = /\bnpm\s+(?:ci|install|i|rebuild)\b/;
const elsewhere = /--prefix|--global|\s-g\b/;
// A step that installs or rebuilds this repository's dependencies (not a global or --prefix install).
const isRepoInstall = (run: string) =>
	run.split('\n').some((line) => !line.trim().startsWith('#') && installCommand.test(line) && !elsewhere.test(line));
const workspacePath =
	/(\$\{\{\s*github\.workspace\s*\}\}|\$GITHUB_WORKSPACE|\$\{GITHUB_WORKSPACE\})\/(?!node_modules\b)/g;
// Actions whose path inputs name files in the workspace, and those inputs.
const pathActions: [RegExp, string[]][] = [
	[/^actions\/(upload|download)-artifact|^actions\/cache/, ['path']],
	[/^benchmark-action\//, ['output-file-path']],
	[/^softprops\/action-gh-release/, ['files', 'body_path']],
];

/** A workspace path an action reads: pro's own files now live in `home` (the stage or pro/). */
function homePath(path: string, home: string): string {
	const trimmed = path.trim();
	if (trimmed.startsWith('!')) return path.replace(trimmed, '!' + homePath(trimmed.slice(1), home).trim());
	if (!trimmed || /^[/~$]/.test(trimmed) || trimmed.startsWith('node_modules')) return path;
	return path.replace(trimmed, `${home}/${trimmed}`);
}

/** A trigger path filter, in repository terms: pro's files are under pro/, core's at the root. */
function triggerPath(pattern: string) {
	const negated = pattern.startsWith('!');
	const path = negated ? pattern.slice(1) : pattern;
	let moved: string;
	if (path === 'core')
		moved = '**'; // the gitlink: any change to core
	else if (path.startsWith('core/')) moved = path.slice('core/'.length);
	else if (path === 'package-lock.json')
		moved = path; // the one lockfile
	else if (path.startsWith('.github/workflows/'))
		moved = `.github/workflows/pro-${path.slice('.github/workflows/'.length)}`;
	else moved = `pro/${path}`;
	return (negated ? '!' : '') + moved;
}

function mapScalars(node: unknown, map: (value: string) => string) {
	if (isScalar(node) && typeof node.value === 'string') node.value = map(node.value);
	else if (isMap(node)) for (const pair of node.items) mapScalars(pair.value, map);
	else if (isSeq(node)) for (const item of node.items) mapScalars(item, map);
}

const toHome = (home: string) => (value: string) =>
	value.replace(workspacePath, (_match, prefix) => `${prefix}/${home}/`);
// `git checkout -- <paths>` restores tracked files; in the stage they are untracked copies, so restore
// the tracked ones from the root.
const gitCheckout = /\bgit checkout -- ([^\n|&;]+)/g;
const rootCheckout = (_match: string, paths: string) => {
	const moved = paths
		.trim()
		.split(/\s+/)
		.map((path) =>
			path === 'package-lock.json' || path === 'core/package-lock.json' ? 'package-lock.json' : triggerPath(path)
		);
	return `git -C "$GITHUB_WORKSPACE" checkout -- ${[...new Set(moved)].join(' ')}${/\s*$/.exec(paths)![0]}`;
};
// `gh api repos/<this repo>/contents/<path>` reads a pro file, now under pro/.
const contentsApi = /(repos\/\$\{\{\s*github\.repository\s*\}\}\/contents\/)(?!pro\/)/g;

const usesOf = (step: YAMLMap) => (typeof step.get('uses') === 'string' ? (step.get('uses') as string) : '');
const runOf = (step: YAMLMap) => (typeof step.get('run') === 'string' ? (step.get('run') as string) : undefined);
const installSideLine = /^\s*(#.*|set -[a-z]+( pipefail)?|mkdir -p [^;&|]+)?\s*$/;
/** An install step must only install: anything else it runs would run at the root, before staging. */
function checkInstallStep(run: string, where: string) {
	for (const line of run.split('\n')) {
		if (installSideLine.test(line) || (installCommand.test(line) && !/&&|\|\||;|\|/.test(line))) continue;
		throw new Error(`${where}: an install step also runs "${line.trim()}"; port this step`);
	}
}
const isInstall = (step: YAMLMap) =>
	isRepoInstall(runOf(step) ?? '') && [undefined, '.'].includes(step.get('working-directory') as string | undefined);

function transformUses(step: YAMLMap, home: string | undefined) {
	const uses = usesOf(step);
	const inputs = step.get('with') as YAMLMap | undefined;
	if (!isMap(inputs)) return;
	if (uses.startsWith('actions/checkout')) {
		const path = inputs.get('path');
		if (inputs.has('repository')) {
			// A second checkout (a component under test) lands where pro's steps read it.
			if (home && typeof path === 'string') inputs.set('path', homePath(path, home));
			return;
		}
		inputs.delete('submodules');
		// The stage needs the whole tree; a job that runs in pro/ needs its sparse paths moved.
		if (home === STAGE) {
			inputs.delete('sparse-checkout');
			inputs.delete('sparse-checkout-cone-mode');
		} else if (home) {
			const sparse = inputs.get('sparse-checkout');
			if (typeof sparse === 'string') {
				inputs.set(
					'sparse-checkout',
					sparse
						.split('\n')
						.map((line) => (line.trim() ? `pro/${line.trim()}` : line))
						.join('\n')
				);
			}
		}
		if (inputs.items.length === 0) step.delete('with');
		return;
	}
	if (uses.startsWith('actions/setup-node') && inputs.get('node-version-file')) {
		inputs.set('node-version-file', `pro/${String(inputs.get('node-version-file')).replace(/^\.\//, '')}`);
	}
	if (uses.startsWith('docker/build-push-action')) inputs.set('file', `pro/${inputs.get('file') ?? 'Dockerfile'}`);
	const keys = home ? pathActions.find(([pattern]) => pattern.test(uses))?.[1] : undefined;
	for (const key of keys ?? []) {
		const value = inputs.get(key);
		if (typeof value !== 'string') continue;
		inputs.set(
			key,
			value
				.split('\n')
				.map((line) => toHome(home!)(homePath(line, home!)))
				.join('\n')
		);
	}
}

function transformJob(id: string, job: YAMLMap, doc: Document) {
	const name = job.get('name');
	if (typeof name === 'string') job.set('name', `Pro ${name}`);
	else job.items.unshift(doc.createPair('name', `Pro ${id}`));
	const steps = job.get('steps') as YAMLSeq<YAMLMap> | undefined;
	if (!steps || !isSeq(steps)) return;
	const items = steps.items;
	// Only a job that checks out this repository runs its code; the others (API calls, dispatches) keep
	// running where they did.
	const checksOut = items.some((step) => {
		const inputs = step.get('with') as YAMLMap | undefined;
		return usesOf(step).startsWith('actions/checkout') && !(isMap(inputs) && inputs.has('repository'));
	});
	if (!checksOut) {
		for (const step of items) {
			transformUses(step, undefined);
			const run = runOf(step);
			if (run !== undefined) step.set('run', run.replace(contentsApi, '$1pro/'));
		}
		return;
	}
	let lastInstall = -1;
	items.forEach((step, index) => {
		if (isInstall(step)) lastInstall = index;
	});
	// A job that reads core's files or the lock needs the stage, and so an install, even if it had none.
	const text = JSON.stringify([job.toJSON().env, items.map((step) => [runOf(step), step.toJSON().env])]);
	if (lastInstall < 0 && /(^|[\s'"=/])core\/|package-lock\.json/.test(text)) {
		let setup = -1;
		items.forEach((step, index) => {
			if (/^actions\/(checkout|setup-node)/.test(usesOf(step))) setup = index;
		});
		lastInstall = setup + 1;
		items.splice(
			lastInstall,
			0,
			doc.createNode({
				'name': 'Install dependencies',
				'run': 'npm ci --ignore-scripts',
				'working-directory': '.',
			}) as YAMLMap
		);
	}
	const home = lastInstall >= 0 ? STAGE : 'pro';
	mapScalars(job.get('env', true), toHome(home));
	items.forEach((step, index) => {
		transformUses(step, home);
		const run = runOf(step);
		if (run === undefined) {
			mapScalars(step.get('env', true), toHome(home));
			return;
		}
		const directory = step.get('working-directory');
		if (isInstall(step)) checkInstallStep(run, `${id} step ${index}`);
		if (index <= lastInstall) {
			step.set(
				'run',
				run.replace(/(^|[\s"'])\.github\/scripts\//g, '$1pro/.github/scripts/').replace(contentsApi, '$1pro/')
			);
			if (directory === undefined) step.set('working-directory', '.');
			return;
		}
		step.set('run', toHome(home)(run).replace(contentsApi, '$1pro/').replace(gitCheckout, rootCheckout));
		mapScalars(step.get('env', true), toHome(home));
		if (typeof directory === 'string' && !/^[/~$]/.test(directory) && directory !== '.') {
			step.set('working-directory', `${home}/${directory}`);
		}
	});
	if (home === STAGE) {
		const stage = doc.createNode({
			'name': 'Stage the harper-pro layout',
			'run': 'node pro/build-tools/stage.mts',
			'working-directory': '.',
		}) as YAMLMap;
		items.splice(lastInstall + 1, 0, stage);
	}
	const defaults = (job.get('defaults') as YAMLMap | undefined) ?? (doc.createNode({}) as YAMLMap);
	const runDefaults = (defaults.get('run') as YAMLMap | undefined) ?? (doc.createNode({}) as YAMLMap);
	if (runDefaults.has('working-directory')) throw new Error(`job ${id} already sets a default working-directory`);
	runDefaults.set('working-directory', home);
	defaults.set('run', runDefaults);
	job.set('defaults', defaults);
}

export function transformWorkflow(text: string, file: string) {
	const doc = parseDocument(text);
	const name = doc.get('name');
	doc.set('name', `Pro ${typeof name === 'string' ? name : file}`);
	const on = doc.get('on') as YAMLMap | undefined;
	if (on && isMap(on)) {
		for (const pair of on.items) {
			const trigger = pair.value;
			if (!isMap(trigger)) continue;
			for (const key of ['paths', 'paths-ignore']) {
				const paths = trigger.get(key);
				if (!isSeq(paths)) continue;
				for (const item of paths.items) if (isScalar(item)) item.value = triggerPath(String(item.value));
			}
		}
	}
	const jobs = doc.get('jobs') as YAMLMap | undefined;
	if (!jobs || !isMap(jobs)) throw new Error(`${file} has no jobs`);
	for (const pair of jobs.items) {
		transformJob(String(isScalar(pair.key) ? pair.key.value : pair.key), pair.value as YAMLMap, doc);
	}
	return doc.toString({ lineWidth: 0 });
}

/** docs.yaml checks the repository out into harper-pro/ beside the documentation site and points the
 *  site at core's and pro's docs; only those two paths and its trigger move. */
function transformDocsWorkflow(text: string) {
	const replacements: [string, string][] = [
		['name: Docs\n', 'name: Pro Docs\n'],
		[
			"      - 'docs/**'\n      - 'core'\n      - '.github/workflows/docs.yaml'\n",
			"      - 'pro/docs/**'\n      - 'docs/**'\n      - '.github/workflows/pro-docs.yaml'\n",
		],
		['    name: Build documentation site\n', '    name: Pro Build documentation site\n'],
		['          submodules: true\n', ''],
		[
			'HARPER_DOCS_PATH: ${{ github.workspace }}/harper-pro/core\n',
			'HARPER_DOCS_PATH: ${{ github.workspace }}/harper-pro\n',
		],
		[
			'HARPER_PRO_DOCS_PATH: ${{ github.workspace }}/harper-pro\n',
			'HARPER_PRO_DOCS_PATH: ${{ github.workspace }}/harper-pro/pro\n',
		],
	];
	for (const [from, to] of replacements) {
		if (!text.includes(from)) throw new Error(`docs.yaml: expected ${JSON.stringify(from)}; port this step`);
		text = text.replace(from, to);
	}
	return text;
}

export const specialWorkflows: Record<string, (text: string) => string> = { 'docs.yaml': transformDocsWorkflow };

const dockerRewrites: [RegExp, string][] = [
	[/npm run package\b/g, 'npm run pro:package'],
	[/\/tmp\/harper-pro-source\/core\/build-tools\//g, '/tmp/harper-pro-source/build-tools/'],
	[/\/tmp\/harper-pro-source\/package-lock\.json/g, `/tmp/harper-pro-source/${STAGE}/package-lock.json`],
	[/\/usr\/src\/harper-pro\/build-tools\//g, '/usr/src/harper-pro/pro/build-tools/'],
	[/^COPY LICENSE\.md /gm, 'COPY pro/LICENSE.md '],
];
const staleDockerPath =
	/npm run package\b|\/tmp\/harper-pro-source\/(core\/|package-lock)|\/usr\/src\/harper-pro\/(build-tools|core)\/|^COPY (?!--|\. \.|pro\/|<<)\S+ /m;

/** harper-pro's Dockerfiles, built with the repository root as context. Fails if a path that names the
 *  old layout survives. */
export function transformDockerfile(text: string, file: string) {
	for (const [pattern, replacement] of dockerRewrites) text = text.replace(pattern, replacement);
	const stale = staleDockerPath.exec(text);
	if (stale) throw new Error(`${file}: "${stale[0]}" still names the harper-pro layout; port this step`);
	if (!text.includes('npm run pro:package')) throw new Error(`${file}: no npm run pro:package; port this step`);
	return text;
}
