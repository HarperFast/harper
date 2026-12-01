// Moves harper-pro's workflows into .github/workflows as pro-*.y*ml. Each job keeps its steps; what changes
// is where they run. Install, rebuild and action steps stay at the repository root (one install), a
// "Stage" step rebuilds the harper-pro layout after them, and every other `run` step runs in pro-stage/,
// where pro's paths (including core/…) mean what they meant in harper-pro.
import { Document, isMap, isScalar, isSeq, parseDocument, type YAMLMap, type YAMLSeq } from 'yaml';

export const STAGE = 'pro-stage';

/** Dropped rather than moved, with the reason recorded in the commit message. */
export const droppedWorkflows: Record<string, string> = {
	'sync-core.yaml': 'there is no core submodule to sync',
	'companion-check.yaml': 'there are no companion PRs between the two repositories',
	'cherry-pick-patch.yml': "harper's cherry-pick-patch.yml now cherry-picks every PR, pro/ included",
	'review-coverage.yml': "harper's review-coverage.yml now covers every PR, pro/ included",
	'lint-code.yaml':
		"harper's lint and format workflows now cover pro/ (oxlint reads pro/.oxlintrc.json; prettier reads pro/package.json's config)",
};

const rootRun = /\bnpm\s+(?:ci|install|i|rebuild)\b/;
const workspacePath =
	/(\$\{\{\s*github\.workspace\s*\}\}|\$GITHUB_WORKSPACE|\$\{GITHUB_WORKSPACE\})\/(?!node_modules\b)/g;

/** A path an action reads relative to the workspace: pro's own files now live in the stage. */
export function stagePath(path: string) {
	const trimmed = path.trim();
	if (!trimmed || /^[/~$!]/.test(trimmed) || trimmed.startsWith('node_modules')) return path;
	return path.replace(trimmed, `${STAGE}/${trimmed}`);
}

/** A trigger path filter, in repository terms: pro's files are under pro/, core's at the root. */
export function triggerPath(pattern: string) {
	const negated = pattern.startsWith('!');
	const path = negated ? pattern.slice(1) : pattern;
	const moved = path.startsWith('core/') ? path.slice('core/'.length) : `pro/${path}`;
	return (negated ? '!' : '') + moved;
}

function mapScalars(node: unknown, map: (value: string) => string) {
	if (isScalar(node) && typeof node.value === 'string') node.value = map(node.value);
	else if (isMap(node)) for (const pair of node.items) mapScalars(pair.value, map);
	else if (isSeq(node)) for (const item of node.items) mapScalars(item, map);
}

const toStage = (value: string) => value.replace(workspacePath, (_match, prefix) => `${prefix}/${STAGE}/`);

function isRootStep(step: YAMLMap) {
	if (step.has('uses')) return true;
	const run = step.get('run');
	return typeof run === 'string' && rootRun.test(run);
}

function transformStep(step: YAMLMap) {
	const uses = step.get('uses');
	const inputs = step.get('with') as YAMLMap | undefined;
	if (typeof uses === 'string') {
		if (uses.startsWith('actions/checkout') && inputs) {
			inputs.delete('submodules');
			if (inputs.items.length === 0) step.delete('with');
		}
		if (inputs && isMap(inputs)) {
			for (const key of ['path', 'output-file-path']) {
				const value = inputs.get(key);
				if (typeof value === 'string') inputs.set(key, value.split('\n').map(stagePath).join('\n'));
			}
			if (uses.startsWith('actions/setup-node') && inputs.get('node-version-file')) {
				inputs.set('node-version-file', `pro/${String(inputs.get('node-version-file')).replace(/^\.\//, '')}`);
			}
			if (uses.startsWith('docker/build-push-action')) {
				inputs.set('file', `pro/${inputs.get('file') ?? 'Dockerfile'}`);
			}
		}
		mapScalars(step.get('env', true), toStage);
		return;
	}
	const run = step.get('run');
	if (typeof run !== 'string') return;
	if (isRootStep(step)) {
		step.set('run', run.replace(/(^|[\s"'])\.github\/scripts\//g, '$1pro/.github/scripts/'));
		if (!step.has('working-directory')) step.set('working-directory', '.');
	} else {
		step.set('run', toStage(run));
		mapScalars(step.get('env', true), toStage);
	}
}

function transformJob(id: string, job: YAMLMap, doc: Document) {
	const name = job.get('name');
	if (typeof name === 'string') job.set('name', `Pro ${name}`);
	else job.items.unshift(doc.createPair('name', `Pro ${id}`));
	mapScalars(job.get('env', true), toStage);
	const steps = job.get('steps') as YAMLSeq<YAMLMap> | undefined;
	if (!steps || !isSeq(steps)) return;
	const items = steps.items;
	items.forEach(transformStep);
	// Only a job that checks out this repository runs its code; the others (API calls, dispatches) keep
	// running where they did.
	const checksOut = items.some((step) => {
		const uses = step.get('uses');
		const inputs = step.get('with') as YAMLMap | undefined;
		return (
			typeof uses === 'string' && uses.startsWith('actions/checkout') && !(isMap(inputs) && inputs.has('repository'))
		);
	});
	if (!checksOut) {
		for (const step of items) {
			if (step.get('working-directory') === '.' && !step.has('uses')) step.delete('working-directory');
		}
		return;
	}
	const firstStaged = items.findIndex((step) => typeof step.get('run') === 'string' && !isRootStep(step));
	if (firstStaged < 0) return;
	let lastRoot = -1;
	for (let i = 0; i < firstStaged; i++) if (isRootStep(items[i])) lastRoot = i;
	const stage = doc.createNode({
		'name': 'Stage the harper-pro layout',
		'run': 'node pro/build-tools/stage.mts',
		'working-directory': '.',
	}) as YAMLMap;
	items.splice(lastRoot + 1, 0, stage);
	const defaults = (job.get('defaults') as YAMLMap | undefined) ?? (doc.createNode({}) as YAMLMap);
	const runDefaults = (defaults.get('run') as YAMLMap | undefined) ?? (doc.createNode({}) as YAMLMap);
	if (!runDefaults.has('working-directory')) runDefaults.set('working-directory', STAGE);
	defaults.set('run', runDefaults);
	job.set('defaults', defaults);
}

export function transformWorkflow(text: string) {
	const doc = parseDocument(text);
	const name = doc.get('name');
	doc.set('name', `Pro ${typeof name === 'string' ? name : 'workflow'}`);
	const on = doc.get('on') as YAMLMap | undefined;
	if (on && isMap(on)) {
		for (const pair of on.items) {
			const trigger = pair.value;
			if (!isMap(trigger)) continue;
			for (const key of ['paths', 'paths-ignore']) {
				const paths = trigger.get(key);
				if (isSeq(paths))
					for (const item of paths.items) if (isScalar(item)) item.value = triggerPath(String(item.value));
			}
		}
	}
	mapScalars(doc.get('env', true), toStage);
	const jobs = doc.get('jobs') as YAMLMap | undefined;
	if (!jobs || !isMap(jobs)) throw new Error('workflow has no jobs');
	for (const pair of jobs.items)
		transformJob(String(isScalar(pair.key) ? pair.key.value : pair.key), pair.value as YAMLMap, doc);
	return doc.toString({ lineWidth: 0 });
}

/** docs.yaml checks the repository out into harper-pro/ beside the documentation site and points the
 *  site at core's and pro's docs; only those two paths and its trigger move. */
export function transformDocsWorkflow(text: string) {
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

/** harper-pro's Dockerfiles, built with the repository root as context. */
export function transformDockerfile(text: string) {
	return text
		.replace(/npm run package\b/g, 'npm run pro:package')
		.replace(/\/tmp\/harper-pro-source\/core\/build-tools\//g, '/tmp/harper-pro-source/build-tools/')
		.replace(/\/tmp\/harper-pro-source\/package-lock\.json/g, `/tmp/harper-pro-source/${STAGE}/package-lock.json`)
		.replace(/\/usr\/src\/harper-pro\/build-tools\//g, '/usr/src/harper-pro/pro/build-tools/')
		.replace(/^COPY LICENSE\.md /m, 'COPY pro/LICENSE.md ');
}
