// Moves harper-pro's workflows into .github/workflows as pro-*.y*ml. Steps keep their commands; what
// changes is the paths they name and the scripts they call: everything runs from the repository root, so
// pro's files are under pro/, core's at the root, the build in dist/ (pro at dist/pro/), and pro's npm
// scripts are the root's pro:* scripts (proPaths.mts).
import { type Document, isMap, isScalar, isSeq, parseDocument, type YAMLMap, type YAMLSeq } from 'yaml';
import { mapCommand, mapPath } from './proPaths.mts';

/** Dropped rather than moved, with the reason recorded in the commit message. */
export const droppedWorkflows: Record<string, string> = {
	'sync-core.yaml': 'there is no core submodule to sync',
	'companion-check.yaml': 'there are no companion PRs between the two repositories',
	'cherry-pick-patch.yml': "harper's cherry-pick-patch.yml cherry-picks every PR, pro/ included",
	'review-coverage.yml': "harper's review-coverage.yml covers every PR, pro/ included",
	'docs-preview.yaml': "harper's docs-preview.yaml answers the same docs-preview label on every PR",
	'lint-code.yaml':
		"harper's lint and format workflows cover pro/ (oxlint reads pro/.oxlintrc.json for pro/; prettier reads pro/.prettierrc.json)",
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

// Action inputs that name workspace paths.
const pathInputs = new Set(['path', 'output-file-path', 'files', 'body_path', 'cache-dependency-path']);
// `gh api repos/<this repo>/contents/<path>` reads a file of this repository.
const contentsApi = /(repos\/\$\{\{\s*github\.repository\s*\}\}\/contents\/)([^?"'\s]+)/g;

export type Paths = { proEntries: Set<string>; proScripts: Set<string> };

function mapScalars(node: unknown, map: (value: string) => string) {
	if (isScalar(node) && typeof node.value === 'string') node.value = map(node.value);
	else if (isMap(node)) for (const pair of node.items) mapScalars(pair.value, map);
	else if (isSeq(node)) for (const item of node.items) mapScalars(item, map);
}

function transformStep(step: YAMLMap, paths: Paths) {
	const command = (text: string) =>
		mapCommand(text, paths.proEntries, paths.proScripts).replace(
			contentsApi,
			(_match, prefix, path) => prefix + mapPath(path, paths.proEntries)
		);
	const run = step.get('run');
	if (typeof run === 'string') step.set('run', command(run));
	mapScalars(step.get('env', true), command);
	const directory = step.get('working-directory');
	if (typeof directory === 'string' && !/^[/~$]/.test(directory)) {
		step.set('working-directory', mapPath(directory, paths.proEntries));
	}
	const uses = typeof step.get('uses') === 'string' ? (step.get('uses') as string) : '';
	const inputs = step.get('with') as YAMLMap | undefined;
	if (!uses || !isMap(inputs)) return;
	if (uses.startsWith('actions/checkout') && !inputs.has('repository')) {
		inputs.delete('submodules');
		const sparse = inputs.get('sparse-checkout');
		if (typeof sparse === 'string') {
			inputs.set(
				'sparse-checkout',
				sparse
					.split('\n')
					.map((line) => (line.trim() ? mapPath(line.trim(), paths.proEntries) : line))
					.join('\n')
			);
		}
		if (inputs.items.length === 0) step.delete('with');
		return;
	}
	if (uses.startsWith('actions/setup-node') && inputs.get('node-version-file')) {
		inputs.set('node-version-file', mapPath(String(inputs.get('node-version-file')), paths.proEntries));
	}
	if (uses.startsWith('docker/build-push-action')) inputs.set('file', `pro/${inputs.get('file') ?? 'Dockerfile'}`);
	for (const pair of inputs.items) {
		const key = isScalar(pair.key) ? String(pair.key.value) : '';
		if (!pathInputs.has(key) || !isScalar(pair.value) || typeof pair.value.value !== 'string') continue;
		pair.value.value = pair.value.value
			.split('\n')
			.map((line) => {
				const trimmed = line.trim();
				if (!trimmed || /^[/~$]/.test(trimmed)) return line;
				const negated = trimmed.startsWith('!');
				const moved = mapPath(negated ? trimmed.slice(1) : trimmed, paths.proEntries);
				return line.replace(trimmed, (negated ? '!' : '') + moved);
			})
			.join('\n');
	}
	mapScalars(inputs, (value) =>
		value.replace(/\$\{\{\s*github\.workspace\s*\}\}\/[^\s'"]+/g, (match) => command(match))
	);
}

// harper-pro's root lock was the package's lock. The root lock is harper's now; pro's is derived
// (pro/build-tools/proPackage.mts), to the path build-pro.sh writes it.
const rootLock = '${{ github.workspace }}/package-lock.json';
const proLockPath = 'node_modules/.cache/harper-pro-package-lock.json';

/** A job that checks an install against the package's lock derives pro's lock after checking out. */
function deriveProLock(id: string, job: YAMLMap, doc: Document) {
	const env = job.get('env');
	if (!isMap(env)) return;
	const locks = env.items.filter((pair) => isScalar(pair.value) && pair.value.value === rootLock);
	if (locks.length === 0) return;
	for (const pair of locks) (pair.value as { value: string }).value = '${{ github.workspace }}/' + proLockPath;
	const steps = job.get('steps') as YAMLSeq<YAMLMap>;
	const uses = (prefix: string) => steps.items.findIndex((step) => String(step.get('uses') ?? '').startsWith(prefix));
	const checkout = uses('actions/checkout');
	if (checkout < 0) throw new Error(`job ${id} reads the package lock but checks nothing out; port this step`);
	// proPackage.mts needs the job's Node (type stripping, fs.globSync), not the runner's default.
	const node = uses('actions/setup-node');
	steps.items.splice(
		Math.max(checkout, node) + 1,
		0,
		doc.createNode({
			name: "Derive Pro's package lock",
			run: `mkdir -p node_modules/.cache\nnode pro/build-tools/proPackage.mts lock > ${proLockPath}\n`,
		}) as YAMLMap
	);
}

function transformJob(id: string, job: YAMLMap, doc: Document, paths: Paths) {
	const name = job.get('name');
	if (typeof name === 'string') job.set('name', `Pro ${name}`);
	else job.items.unshift(doc.createPair('name', `Pro ${id}`));
	mapScalars(job.get('env', true), (value) => mapCommand(value, paths.proEntries, paths.proScripts));
	// Matrix rows name test files that steps pass to pro's runners.
	mapScalars(job.getIn(['strategy', 'matrix'], true), (value) =>
		/^[\w.-]+(\/[\w.@-]+)+$/.test(value) ? mapPath(value, paths.proEntries) : value
	);
	const steps = job.get('steps') as YAMLSeq<YAMLMap> | undefined;
	if (steps && isSeq(steps)) for (const step of steps.items) transformStep(step, paths);
	if (steps && isSeq(steps)) deriveProLock(id, job, doc);
}

/** A trigger path filter, in repository terms. */
function triggerPath(pattern: string, paths: Paths) {
	const negated = pattern.startsWith('!');
	const path = negated ? pattern.slice(1) : pattern;
	let moved: string;
	if (path === 'core')
		moved = '**'; // the gitlink: any change to core
	else if (path.startsWith('.github/workflows/'))
		moved = `.github/workflows/pro-${path.slice('.github/workflows/'.length)}`;
	else moved = mapPath(path, paths.proEntries);
	return (negated ? '!' : '') + moved;
}

export function transformWorkflow(text: string, file: string, paths: Paths) {
	const doc = parseDocument(text);
	const name = doc.get('name');
	doc.set('name', `Pro ${typeof name === 'string' ? name : file}`);
	const on = doc.get('on') as YAMLMap | undefined;
	if (on && isMap(on)) {
		for (const pair of on.items) {
			const trigger = pair.value;
			if (!isMap(trigger)) continue;
			for (const key of ['paths', 'paths-ignore']) {
				const filters = trigger.get(key);
				if (!isSeq(filters)) continue;
				for (const item of filters.items) if (isScalar(item)) item.value = triggerPath(String(item.value), paths);
			}
		}
	}
	mapScalars(doc.get('env', true), (value) => mapCommand(value, paths.proEntries, paths.proScripts));
	const jobs = doc.get('jobs') as YAMLMap | undefined;
	if (!jobs || !isMap(jobs)) throw new Error(`${file} has no jobs`);
	for (const pair of jobs.items) {
		transformJob(String(isScalar(pair.key) ? pair.key.value : pair.key), pair.value as YAMLMap, doc, paths);
	}
	let out = doc.toString({ lineWidth: 0 });
	for (const [from, to] of publishedLayoutPaths[file] ?? []) {
		if (!out.includes(from)) throw new Error(`${file}: expected ${JSON.stringify(from)}; port this step`);
		out = out.replace(from, to);
	}
	return out;
}

/** Paths into a published harper-pro release (installed from npm), which keeps its own layout. The path
 *  mapping above takes them for paths in this repository. */
const publishedLayoutPaths: Record<string, [string, string][]> = {
	'integration-tests.yaml': [
		['for file in package.json dist/pro/bin/harper.js; do', 'for file in package.json dist/bin/harper.js; do'],
	],
};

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
	[
		/\/tmp\/harper-pro-source\/package-lock\.json/g,
		'/tmp/harper-pro-source/node_modules/.cache/harper-pro-package-lock.json',
	],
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
