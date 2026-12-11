import chalk from 'chalk';
import { randomBytes } from 'node:crypto';
import {
	accessSync,
	constants,
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import YAML from 'yaml';
import { prompts } from '../utility/interactivePrompts.ts';
import { cliOperations, transportContext } from './cliOperations.ts';
import {
	assertGithubVariableSettable,
	checkPreviewWorkflowFile,
	deployActionBuild,
	rawStringArg,
	readCheckoutWorkflow,
	resolveGithubRepository,
	resolveSetupTarget,
	LOOPBACK_HOST,
	passesTargetToDeployAction,
	setupGithubVariable,
	VariableNamesAnotherCluster,
} from './deploySetupGithubActions.ts';
import {
	ACTIONS_POLICY_DOCS,
	type BranchCopy,
	createActionsPolicy,
	prepareActionsPolicy,
	readFileOnBranch,
} from './actionsEventPolicy.ts';
import {
	fetchSecretsPublicKey,
	resolveDeployToken,
	resolveGitHost,
	sealDeployCredential,
	SecretNotGranted,
} from './deploySetup.ts';
import {
	CI_PREVIEW_OPERATIONS,
	PREVIEW_CLEANUP_ENVIRONMENT,
	PREVIEW_ENVIRONMENT,
	PREVIEW_TARGET_VARIABLE,
	PREVIEW_WORKFLOW,
	canonicalWorkflowPath,
	defaultPreviewDomain,
	derivePreviewNames,
} from '../utility/previewIdentity.ts';
import { deriveGitSecretName } from '../utility/componentNames.ts';

export { ACTIONS_POLICY_DOCS };

function usageError(message: string): Error {
	return Object.assign(new Error(message), { statusCode: 400 });
}

export interface StarterWorkflowOptions {
	app: string;
	branch: string;
	environment?: string;
	/** Passed to the action only when it is not the target's default. */
	domain?: string;
	credential?: boolean;
	shared?: boolean;
	/** Deploy what the starter build workflow uploads, rather than have the cluster fetch the PR's commit. */
	build?: boolean;
	/** The deploy-action reference, for rendering a starter an earlier release wrote. */
	action?: string;
}

/**
 * Pinned by commit, so a moved tag cannot change what runs with the preview identity. Setup's workflow check does not
 * read inside an action, so keeping a PR's code away from that identity rests on this version never checking out the
 * PR's head: check that again before moving the pin.
 */
const DEPLOY_ACTION = 'HarperFast/deploy-action@d4abfe2dc005ddc3a2466695daac2836dbb8836b # v1.1.0';
/** What earlier releases pinned in the starters they wrote, which setup still takes as its own when one is kept. */
const EARLIER_DEPLOY_ACTIONS = ['HarperFast/deploy-action@a4a8af4e47add946657310b546f9e483d44b5cc5 # v1.0.1'];

export const PREVIEW_BUILD_WORKFLOW = 'preview-build.yaml';
const PREVIEW_ARTIFACT = 'preview-app';

/**
 * The smallest workflow the preview policies match. It runs from the default branch and
 * never checks out the PR, so a PR cannot change what runs with the identity, and the cluster fetches the PR's commit
 * itself. Cleanup runs in its own environment, which carries no required reviewers, so a closure never waits for an
 * approval. The action deploys only while the PR is open at its commit, and drops what it deployed if the PR closed
 * meanwhile. Both jobs stay skipped until setup has set the target variable, so a copy committed before setup finishes
 * runs nothing.
 */
export function starterPreviewWorkflow({
	app,
	branch,
	environment = PREVIEW_ENVIRONMENT,
	domain,
	credential,
	shared,
	build,
	action = DEPLOY_ACTION,
}: StarterWorkflowOptions): string {
	const job = (name: string, condition: string, jobEnvironment: string, step: string, extra: string[]) => [
		`  ${name}:`,
		`    if: vars.${PREVIEW_TARGET_VARIABLE} != '' && ${condition} && ${SAME_REPOSITORY}`,
		'    runs-on: ubuntu-latest',
		`    environment: ${jobEnvironment}`,
		'    permissions:',
		'      id-token: write',
		'      pull-requests: write',
		'      deployments: write',
		...extra,
		'    steps:',
		`      - name: ${step}`,
		`        uses: ${action}`,
		'        with:',
		`          target: \${{ vars.${PREVIEW_TARGET_VARIABLE} }}`,
		`          app: ${JSON.stringify(app)}`,
		'          preview: true',
	];
	return [
		'# Written by `harper preview setup`.',
		...(build
			? [
					`# Deploys what ${PREVIEW_BUILD_WORKFLOW} builds for the pull request's head commit, from a run in this repository.`,
				]
			: []),
		`# From December 2, 2026, in a public repository, pull_request_target runs only if an Actions event policy targeting this repository and this file allows it. ${ACTIONS_POLICY_DOCS}`,
		'name: Preview',
		'on:',
		'  pull_request_target:',
		'    types: [opened, reopened, synchronize, closed]',
		`    branches: [${JSON.stringify(branch)}]`,
		'permissions: {}',
		'jobs:',
		...job('deploy', "github.event.action != 'closed'", environment, 'Deploy the preview', [
			...(build ? ['      actions: read'] : []),
			'    concurrency:',
			'      group: harper-preview-${{ github.event.pull_request.number }}',
		]),
		...(build ? [`          build_workflow: ${PREVIEW_BUILD_WORKFLOW}`] : []),
		...(credential ? ['          credential: true'] : []),
		...(domain ? [`          domain: ${JSON.stringify(domain)}`] : []),
		...(shared ? ['          branched_databases: false'] : []),
		...job('cleanup', "github.event.action == 'closed'", PREVIEW_CLEANUP_ENVIRONMENT, 'Remove the preview', []),
		'',
	].join('\n');
}

const SAME_REPOSITORY = 'github.event.pull_request.head.repo.full_name == github.repository';

const CHECKOUT_ACTION = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1';
const SETUP_NODE_ACTION = 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0';
const UPLOAD_ARTIFACT_ACTION = 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2';

/**
 * `pull_request` runs the PR's own copy of this, which as written asks for a read-only token and no secrets; a
 * same-repository PR can change that copy, but its run cannot act as the preview identity, whose trust policies match
 * only `pull_request_target`. It checks out the head commit because deploy-action finds the run by it.
 */
export function starterBuildWorkflow({ branch, nvmrc }: { branch: string; nvmrc: boolean }): string {
	return [
		'# Written by `harper preview setup`. As written, it builds each pull request with a read-only token and no secrets,',
		`# and the Preview workflow deploys the ${PREVIEW_ARTIFACT} artifact it uploads.`,
		'name: Preview build',
		'on:',
		'  pull_request:',
		'    types: [opened, reopened, synchronize]',
		`    branches: [${JSON.stringify(branch)}]`,
		'permissions:',
		'  contents: read',
		'jobs:',
		'  build:',
		`    if: vars.${PREVIEW_TARGET_VARIABLE} != '' && ${SAME_REPOSITORY}`,
		'    runs-on: ubuntu-latest',
		'    steps:',
		`      - uses: ${CHECKOUT_ACTION}`,
		'        with:',
		'          ref: ${{ github.event.pull_request.head.sha }}',
		'          persist-credentials: false',
		`      - uses: ${SETUP_NODE_ACTION}`,
		'        with:',
		nvmrc ? '          node-version-file: .nvmrc' : '          node-version: lts/*',
		'          cache: npm',
		'      - run: npm ci',
		'      - run: npm run build',
		`      - uses: ${UPLOAD_ARTIFACT_ACTION}`,
		'        with:',
		`          name: ${PREVIEW_ARTIFACT}`,
		'          path: |',
		'            .',
		'            !.git/',
		'            !**/node_modules/',
		'            !**/.next/cache/',
		'            !**/.env.local',
		'            !**/.env.?*.local',
		'            !**/.npmrc',
		'          include-hidden-files: true',
		'          if-no-files-found: error',
		'          retention-days: 7',
		'',
	].join('\n');
}

const APP_CONFIG_FILES = ['harper-config.yaml', 'harperdb-config.yaml', 'config.yaml'];

/** A Next.js app the plugin serves from a `.next` built beforehand, which a deploy by reference does not have. */
function servesPrebuiltNext(root: string): boolean {
	const file = APP_CONFIG_FILES.find((name) => existsSync(join(root, name)));
	if (!file) return false;
	let config: unknown;
	try {
		config = YAML.parse(readFileSync(join(root, file), 'utf8'));
	} catch {
		return false;
	}
	if (!config || typeof config !== 'object') return false;
	return Object.entries(config).some(
		([name, entry]: [string, any]) =>
			entry?.prebuilt === true && /^@harperfast\/nextjs(?:@|$)/.test(String(entry.package ?? name))
	);
}

const GIT_HOST = 'github.com';
const NPM_LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json'];
const OTHER_LOCKFILES = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

function packageBuildScript(root: string): unknown {
	try {
		return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))?.scripts?.build;
	} catch {
		return undefined;
	}
}

function npmBuildGaps(root: string, nvmrc: boolean): string[] {
	const gaps: string[] = [];
	if (nvmrc && !isFile(join(root, '.nvmrc'))) {
		gaps.push(
			'reads the Node.js version from .nvmrc, and this checkout has none: add one, or every preview fails at the build.'
		);
	}
	if (!NPM_LOCKFILES.some((name) => isFile(join(root, name)))) {
		const others = OTHER_LOCKFILES.filter((name) => isFile(join(root, name)));
		gaps.push(
			'installs with npm ci, and this checkout has no package-lock.json or npm-shrinkwrap.json for it to install from' +
				(others.length > 0 ? ` (it has ${others.join(', ')})` : '') +
				': change its install step, or every preview fails at the build.'
		);
	}
	const build = packageBuildScript(root);
	if (typeof build !== 'string' || build.trim() === '') {
		gaps.push(
			'runs npm run build, and package.json has no build script: add one or change that step, or every preview fails at the build.'
		);
	}
	return gaps;
}

/** Whether the cluster holds the credential `harper preview deploy credential=true` uses; a string says why setup could not tell. */
async function previewCredentialHeld(transport: any, components: string): Promise<boolean | string> {
	const name = deriveGitSecretName(components, GIT_HOST);
	let listed: any;
	try {
		listed = await cliOperations({ ...transport, operation: 'list_secrets' }, true, { exit: false });
	} catch (error) {
		return (error as Error)?.message ?? String(error);
	}
	if (!Array.isArray(listed?.secrets)) return 'the cluster listed no secrets';
	const row = listed.secrets.find((secret: any) => secret?.name === name);
	return Boolean(row?.kid_matches_custody === true && Array.isArray(row.grants) && row.grants.includes(components));
}

const normalized = (content: string) => content.replace(/\r\n/g, '\n');

function sameFile(path: string, content: string): boolean {
	try {
		return normalized(readFileSync(path, 'utf8')) === normalized(content);
	} catch {
		return false;
	}
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** Never replaces a file: one another writer put there first stays, since setup does not change a workflow that exists. */
function writeNewFile(path: string, content: string): void {
	const staged = join(dirname(path), `.harper-starter-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
	try {
		writeFileSync(staged, content, { flag: 'wx' });
		linkSync(staged, path);
	} finally {
		try {
			rmSync(staged, { force: true });
		} catch {}
	}
}

function previewApp(args: Record<string, any>): string {
	const app = rawStringArg(args, 'app');
	if (!app) throw usageError('`app=<component>` names the application to set up previews for, e.g. app=shop');
	derivePreviewNames(app);
	return app;
}

function positiveNumber(args: Record<string, any>, name: string, integer: boolean): number | undefined {
	const raw = rawStringArg(args, name);
	if (raw === undefined) return undefined;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
		throw usageError(`\`${name}=\` must be a positive ${integer ? 'whole number' : 'number'}`);
	}
	return value;
}

export async function previewSetup(args: Record<string, any>): Promise<void> {
	const interactive = Boolean(process.stdin.isTTY);
	const app = previewApp(args);
	const names = derivePreviewNames(app);
	const transport = transportContext(args);
	const { audience } = await resolveSetupTarget(transport, { operation: 'get_preview_policy', app });

	const notes: string[] = [];
	const reminders: string[] = [];
	const repository = await resolveGithubRepository(args, interactive, notes);
	const branch = rawStringArg(args, 'branch') ?? repository.defaultBranch ?? 'main';
	const branchCopy = (path: string, local: string): BranchCopy => {
		const read = readFileOnBranch(repository.fullName, path, branch);
		if ('reason' in read) return 'unread';
		if ('absent' in read) return 'absent';
		return normalized(read.content) === normalized(local) ? 'same' : 'differs';
	};
	if (repository.defaultBranch && branch !== repository.defaultBranch) {
		throw usageError(
			`pull_request_target runs the workflow from the default branch, ${repository.defaultBranch}, so trust policies ` +
				`pinned at branch=${branch} could never match its runs. Leave branch= out. Nothing was changed.`
		);
	}
	if (!rawStringArg(args, 'branch') && !repository.defaultBranch) {
		notes.push(
			`The repository's default branch was not looked up; the policies pin "${branch}" (pass branch= if not).`
		);
	}
	const workflow = canonicalWorkflowPath(rawStringArg(args, 'workflow') ?? PREVIEW_WORKFLOW);
	const environment = rawStringArg(args, 'environment') ?? PREVIEW_ENVIRONMENT;
	const defaultDomain = defaultPreviewDomain(audience);
	const domain = rawStringArg(args, 'domain')?.toLowerCase().replace(/^\./, '') ?? defaultDomain;
	if (!domain) throw usageError('`domain=<preview domain>` is required when the target is not a host name');
	const dataMode = rawStringArg(args, 'dataMode');
	if (dataMode !== undefined && dataMode !== 'branched' && dataMode !== 'shared') {
		throw usageError('`dataMode=` is `branched` (the default: each preview gets its own database branch) or `shared`');
	}
	if (args.actions_policy !== undefined && typeof args.actions_policy !== 'boolean') {
		throw usageError('`actions_policy=` is `true` or `false`');
	}
	if (args.build !== undefined && typeof args.build !== 'boolean') throw usageError('`build=` is `true` or `false`');
	if (args.host !== undefined && resolveGitHost(args.host) !== GIT_HOST) {
		throw usageError(
			`Previews fetch each PR's commit from ${GIT_HOST}, so host= can only be ${GIT_HOST}. Nothing was changed.`
		);
	}
	const build = args.build === true;
	if (build && basename(workflow).toLowerCase() === PREVIEW_BUILD_WORKFLOW) {
		throw usageError(
			`With build=true, setup writes the build workflow as ${PREVIEW_BUILD_WORKFLOW}: name the preview workflow otherwise. Nothing was changed.`
		);
	}
	const maxPreviews = positiveNumber(args, 'maxPreviews', true);
	const maxTtlDays = positiveNumber(args, 'maxTtlDays', false);

	const checkout = readCheckoutWorkflow(repository, workflow, notes);
	if (checkout?.content !== undefined) {
		const check = checkPreviewWorkflowFile(checkout.content, branch, environment, PREVIEW_CLEANUP_ENVIRONMENT);
		if (check.problems.length > 0) {
			throw usageError(`${workflow} cannot be used for previews: ${check.problems.join('; ')}. Nothing was changed.`);
		}
		const unsafe = check.unsafe ?? [];
		if (unsafe.length > 0 && args.allow_unverified !== true) {
			throw usageError(
				`${workflow} may hand the preview identity to a fork or to a PR's code: setup could not verify ` +
					`${unsafe.join('; ')}. Change the workflow, or pass allow_unverified=true once you have checked it. ` +
					'Nothing was changed.'
			);
		}
		for (const item of [...unsafe, ...check.unverified]) reminders.push(`Not verified from ${workflow}: ${item}.`);
	}
	let writeWorkflow = false;
	if (checkout && checkout.content === undefined) {
		writeWorkflow =
			args.write_workflow === true ||
			(args.write_workflow === undefined &&
				interactive &&
				(await prompts.confirm({
					message: `${workflow} does not exist. Write a starter preview workflow?`,
					default: true,
				})));
	}
	const starterOptions = {
		app,
		branch,
		environment,
		domain: domain === defaultDomain ? undefined : domain,
		shared: dataMode === 'shared',
	};
	const buildStarter = starterPreviewWorkflow({ ...starterOptions, build: true });
	const kept = writeWorkflow ? undefined : checkout?.content;
	const keepsBuildStarter = kept !== undefined && normalized(kept) === normalized(buildStarter);
	const keptDeploy =
		kept === undefined
			? undefined
			: keepsBuildStarter
				? { workflow: PREVIEW_BUILD_WORKFLOW, artifact: PREVIEW_ARTIFACT }
				: deployActionBuild(kept);
	const keptBuildName = keptDeploy?.workflow;
	const keptArtifact = keptDeploy && (keptDeploy.artifact === undefined ? PREVIEW_ARTIFACT : keptDeploy.artifact);
	// The checkout's root: canonicalWorkflowPath keeps the workflow in .github/workflows/.
	const root = checkout && join(dirname(checkout.path), '..', '..');
	const prebuiltNext = root !== undefined && servesPrebuiltNext(root);
	if (writeWorkflow && prebuiltNext && args.build === undefined) {
		throw usageError(
			'The application config serves a prebuilt Next.js app (@harperfast/nextjs with prebuilt: true), and the starter deploys ' +
				"the PR's commit by reference, which has no build. Pass build=true for a starter that builds each pull " +
				'request and deploys the build, or build=false for the other one anyway. Nothing was changed.'
		);
	}
	if (build && checkout?.content !== undefined) {
		notes.push(`build=true changes only the starter setup writes, and ${workflow} is already there.`);
	}
	const buildWorkflow = `${dirname(workflow)}/${typeof keptBuildName === 'string' ? keptBuildName : PREVIEW_BUILD_WORKFLOW}`;
	const buildPath =
		writeWorkflow && build && checkout ? join(dirname(checkout.path), PREVIEW_BUILD_WORKFLOW) : undefined;
	let buildContent = '';
	const writtenNvmrc = root !== undefined && isFile(join(root, '.nvmrc'));
	let writeBuild = false;
	if (buildPath && root) {
		buildContent = starterBuildWorkflow({ branch, nvmrc: writtenNvmrc });
		let existing: string | undefined;
		try {
			existing = readFileSync(buildPath, 'utf8');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				throw usageError(`Couldn't read ${buildWorkflow}: ${(error as Error).message}. Nothing was changed.`);
			}
		}
		// The one setup wrote in an earlier run that stopped before the preview workflow is kept as it is.
		if (existing !== undefined && normalized(existing) !== normalized(buildContent)) {
			throw usageError(
				`${buildWorkflow} is already there, and setup does not change a workflow that exists. Remove it and run ` +
					`setup again, or write ${workflow} yourself. Nothing was changed.`
			);
		}
		writeBuild = existing === undefined;
	}
	// The starter passes HARPER_PREVIEW_TARGET to deploy-action, whose target rules are narrower than the CLI's.
	const passesToDeployAction =
		writeWorkflow ||
		(checkout?.content !== undefined && passesTargetToDeployAction(checkout.content, PREVIEW_TARGET_VARIABLE));
	const target = new URL(audience);
	if (passesToDeployAction && target.protocol === 'http:' && !LOOPBACK_HOST.test(target.hostname)) {
		throw usageError(
			`${writeWorkflow ? `The starter ${workflow}` : workflow} runs HarperFast/deploy-action, which refuses an http:// ` +
				`target other than a loopback address, so it could never reach ${audience}. Set up previews against the ` +
				`cluster's https:// URL, or ${writeWorkflow ? 'write your own workflow' : `change ${workflow}`}. Nothing was changed.`
		);
	}
	const deployAction = passesToDeployAction ? `${workflow} passes it to HarperFast/deploy-action` : undefined;
	if ((!checkout || (checkout.content === undefined && !writeWorkflow)) && args.allow_unverified !== true) {
		throw usageError(
			`Setup could not check ${workflow} ${checkout ? 'because it is not in this checkout' : `from a checkout of ${repository.fullName}`}, ` +
				'and the workflow is what keeps forks and PR code away from the preview identity. Run setup from a checkout ' +
				'of the repository, pass write_workflow=true for a starter one, or allow_unverified=true once you have ' +
				'checked it yourself. Nothing was changed.'
		);
	}
	if (!checkout || (checkout.content === undefined && !writeWorkflow)) {
		reminders.push(
			`Setup did not check ${workflow} (allow_unverified=true): make sure it keeps forks and PR code away from the preview identity.`
		);
	}
	let credential = args.credential === true;
	const deploysBuild = writeWorkflow ? build : keepsBuildStarter;
	const byReference = !deploysBuild && keptDeploy === undefined;
	if (deploysBuild && args.credential === true) {
		throw usageError(
			`\`credential=true\` lets the cluster fetch each PR's commit, and ${workflow} deploys what ${buildWorkflow} ` +
				'builds instead. Leave credential= out. Nothing was changed.'
		);
	}
	const [referenceStarters, credentialStarters] = [false, true].map((withCredential) =>
		[DEPLOY_ACTION, ...EARLIER_DEPLOY_ACTIONS].map((action) =>
			starterPreviewWorkflow({ ...starterOptions, credential: withCredential, action })
		)
	);
	const [referenceStarter] = referenceStarters;
	const [credentialStarter] = credentialStarters;
	const isOneOf = (content: string, starters: string[]) =>
		starters.some((candidate) => normalized(candidate) === normalized(content));
	const keptCustom = kept !== undefined && !isOneOf(kept, [...referenceStarters, ...credentialStarters, buildStarter]);
	const unchecked = keptCustom || (!writeWorkflow && kept === undefined);
	const checksCredential =
		repository.private === true &&
		(byReference || unchecked) &&
		!credential &&
		((kept !== undefined && isOneOf(kept, credentialStarters)) || (unchecked && args.credential !== false));
	const credentialHeld = checksCredential ? await previewCredentialHeld(transport, names.components) : undefined;
	const asksForCredential =
		!credential && repository.private && args.credential === undefined && byReference && credentialHeld !== true;
	if (asksForCredential && interactive) {
		credential = await prompts.confirm({
			message: `${repository.fullName} is private, so the cluster needs a credential to fetch each PR. Set one up now?`,
			default: true,
		});
	}
	if (
		prebuiltNext &&
		args.build !== false &&
		kept !== undefined &&
		isOneOf(kept, [...referenceStarters, ...credentialStarters])
	) {
		reminders.push(
			`The application config serves a prebuilt Next.js app, and ${workflow} deploys the PR's commit by reference, which has ` +
				`no build. To deploy a build, remove ${workflow} and run setup again with write_workflow=true build=true.`
		);
	}
	const starter =
		writeWorkflow && checkout ? (build ? buildStarter : credential ? credentialStarter : referenceStarter) : undefined;
	const inEffect = starter ?? checkout?.content;
	const credentialReminder =
		repository.private === true &&
		args.credential !== false &&
		inEffect !== undefined &&
		isOneOf(inEffect, referenceStarters)
			? `${repository.fullName} is private, and ${workflow} has the cluster fetch each PR's commit with no credential, ` +
				`which it cannot do. Remove ${workflow} and run setup again with write_workflow=true and credential=true, or ` +
				'build=true for a starter that deploys a build.'
			: undefined;
	if (
		unchecked &&
		repository.private === true &&
		args.credential !== false &&
		(credential || credentialHeld === true)
	) {
		reminders.push(
			`${repository.fullName} is private, and setup did not check that ${workflow} passes credential: true to ` +
				"deploy-action, which fetches each PR's commit with the credential the cluster holds. Pass credential=false " +
				'once you have checked it.'
		);
	} else if (!credential && credentialHeld !== undefined && credentialHeld !== true) {
		const fetches = unchecked ? `, if ${workflow} has the cluster fetch them` : '';
		reminders.push(
			credentialHeld === false
				? `${repository.fullName} is private, and the cluster holds no credential granted to ${names.components} to fetch ` +
						`each PR's commit with${fetches}. Run setup again with credential=true to seal one.`
				: `${repository.fullName} is private, and setup could not check that the cluster holds a credential to fetch ` +
						`each PR's commit with${fetches} (${credentialHeld}). If no earlier run sealed one, run setup again with credential=true.`
		);
	}
	if (asksForCredential && !interactive && !credentialReminder && !checksCredential) {
		notes.push(
			`${repository.fullName} is private: the cluster cannot fetch a PR's commit until a credential is set up (credential=true).`
		);
	}
	const actionsPolicy = await prepareActionsPolicy({
		repository,
		workflow,
		checkoutWorkflow: starter ?? checkout?.content,
		starterWorkflows: [...referenceStarters, ...credentialStarters, buildStarter],
		consent: args.actions_policy,
		interactive,
	});
	assertGithubVariableSettable(
		repository,
		PREVIEW_TARGET_VARIABLE,
		audience,
		args.allow_unverified === true,
		deployAction
	);
	// Before anything is written: a cluster without secret custody cannot hold the credential.
	const secretsKey = credential ? await fetchSecretsPublicKey(transport) : undefined;
	const token = secretsKey ? await resolveDeployToken(args, 'github') : undefined;
	if (writeWorkflow && checkout) {
		for (const [path, file] of [
			[checkout.path, workflow],
			...(writeBuild && buildPath ? [[buildPath, buildWorkflow]] : []),
		]) {
			if (existsSync(path)) {
				throw usageError(`${file} appeared while setup ran; run setup again to check it. Nothing was changed.`);
			}
		}
		try {
			mkdirSync(dirname(checkout.path), { recursive: true });
			accessSync(dirname(checkout.path), constants.W_OK);
		} catch (error) {
			throw usageError(`Cannot write ${workflow}: ${(error as Error).message}. Nothing was changed.`);
		}
	}

	const enabled: any = await cliOperations(
		{
			...transport,
			operation: 'enable_previews',
			app,
			repository: repository.fullName,
			repository_id: repository.repositoryId,
			branch,
			audience,
			workflow,
			environment,
			hostSuffix: `.${domain}`,
			...(dataMode && { dataMode }),
			...(maxPreviews !== undefined && { maxPreviews }),
			...(maxTtlDays !== undefined && { maxTtlDays }),
		},
		true
	);
	console.log(chalk.green(`\n✓ The cluster is set up for previews of ${app} from ${repository.fullName}.`));
	console.log(
		chalk.gray(
			`  ${enabled?.message ?? ''}.\n` +
				`  Runs of ${workflow} on ${branch} for pull_request_target act as ${names.user}: in the ${environment} ` +
				`environment it can run ${CI_PREVIEW_OPERATIONS.join(', ')} for ${names.components} only, as isolated ` +
				`applications under .${domain}; in ${PREVIEW_CLEANUP_ENVIRONMENT}, only drop them.\n` +
				`  To remove it all, previews included: harper preview teardown app=${app}`
		)
	);

	const unfinished: string[] = [];
	if (secretsKey) {
		try {
			const { secretName } = await sealDeployCredential(
				{ ...args, token },
				transport,
				'github',
				names.components,
				secretsKey,
				false
			);
			console.log(
				chalk.green(`✓ Sealed a GitHub credential for every preview of ${app} as secret "${secretName}".`) +
					chalk.gray('\n  `harper preview deploy credential=true` uses it.')
			);
		} catch (error) {
			unfinished.push(
				error instanceof SecretNotGranted
					? `The cluster is set up and holds the GitHub credential as secret "${error.secretName}", but granting it to ` +
							`previews failed (${error.message}), so they may not be able to use it. Run setup again with credential=true to grant it.`
					: `The cluster is set up, but the GitHub credential was not stored (${(error as Error).message}). ` +
							'Run setup again with credential=true to seal it.'
			);
		}
	}
	const keptBuild =
		typeof keptBuildName === 'string' && checkout ? join(dirname(checkout.path), keptBuildName) : undefined;
	const missingBuild = keptBuild !== undefined && !isFile(keptBuild);
	const ownBuild =
		keptBuild && [false, true].find((nvmrc) => sameFile(keptBuild, starterBuildWorkflow({ branch, nvmrc })));
	const deployedArtifact = keepsBuildStarter
		? `${PREVIEW_ARTIFACT}, which previews deploy`
		: `the artifact ${workflow} deploys`;
	let workflowWritten = !(missingBuild && keepsBuildStarter);
	const remindOfBuildCopy = (copy: BranchCopy) => {
		if (copy === 'same') return;
		reminders.push(
			copy === 'absent'
				? `${buildWorkflow} is not on ${branch} yet: commit it there, or pull requests opened from ${branch} have no build to deploy.`
				: copy === 'differs'
					? `${buildWorkflow} on ${branch} is not the copy in this checkout, which is the one setup checked: commit this one there.`
					: `Setup could not read ${buildWorkflow} on ${branch}: make sure it is the copy in this checkout, which is the one setup checked.`
		);
	};
	if (keptBuildName === null) {
		reminders.push(
			`Setup could not tell which build workflow ${workflow} deploys: make sure the one its build_workflow names runs ` +
				'on each pull request and uploads the application as the artifact it deploys.'
		);
	} else if (missingBuild && keepsBuildStarter) {
		unfinished.push(
			`${workflow} deploys what ${buildWorkflow} builds, and ${buildWorkflow} is not in this checkout, so every preview ` +
				`would wait for a build that never runs. Remove ${workflow} and run setup again with write_workflow=true build=true to write both.`
		);
	} else if (missingBuild) {
		reminders.push(
			`${workflow} deploys what ${buildWorkflow} builds, and ${buildWorkflow} is not in this checkout: add it, or change ` +
				`the build_workflow of ${workflow}, or every preview waits for a build that never runs.`
		);
	} else if (keptBuild && ownBuild === undefined) {
		reminders.push(
			`${buildWorkflow} is not the one setup writes, and setup did not check it: make sure it runs on each pull ` +
				`request and uploads the application as ${deployedArtifact}.`
		);
	} else if (keptBuild && root) {
		if (keptArtifact !== PREVIEW_ARTIFACT) {
			reminders.push(
				keptArtifact === null
					? `Setup could not tell which artifact ${workflow} deploys: ${buildWorkflow} uploads ${PREVIEW_ARTIFACT}.`
					: `${workflow} deploys the artifact ${keptArtifact}, and ${buildWorkflow} uploads ${PREVIEW_ARTIFACT}: make them ` +
							'match, or every preview waits for an artifact that never comes.'
			);
		}
		for (const gap of npmBuildGaps(root, ownBuild === true)) reminders.push(`${buildWorkflow} ${gap}`);
		remindOfBuildCopy(branchCopy(buildWorkflow, starterBuildWorkflow({ branch, nvmrc: ownBuild === true })));
	}
	if (starter && checkout) {
		// The build workflow first: a preview workflow left waiting for builds that never run would fail every PR.
		const files: [string, string, string][] = [
			...(writeBuild && buildPath ? [[buildPath, buildWorkflow, buildContent] as [string, string, string]] : []),
			[checkout.path, workflow, starter],
		];
		if (buildPath && !writeBuild && !sameFile(buildPath, buildContent)) {
			workflowWritten = false;
			files.length = 0;
			unfinished.push(
				`The cluster is set up, but ${buildWorkflow} changed while setup ran, so setup did not write ${workflow}. Run setup again to check it.`
			);
		}
		for (const [path, file, content] of files) {
			try {
				writeNewFile(path, content);
				console.log(chalk.green(`✓ Wrote ${file}.`));
			} catch (error) {
				workflowWritten = false;
				unfinished.push(
					(error as NodeJS.ErrnoException).code === 'EEXIST'
						? `The cluster is set up, but ${file} appeared while setup ran, so setup did not write it. Run setup again to check it.`
						: `The cluster is set up, but ${file} was not written (${(error as Error).message}). Run setup again with ` +
								`write_workflow=true${build ? ' build=true' : ''} to write it.`
				);
				break;
			}
		}
		if (buildPath && workflowWritten && root) {
			for (const gap of npmBuildGaps(root, writtenNvmrc)) reminders.push(`${buildWorkflow} ${gap}`);
			const copy = branchCopy(buildWorkflow, buildContent);
			if (copy !== 'absent') remindOfBuildCopy(copy);
		}
	}
	for (const note of notes) console.log(chalk.yellow(`  ${note}`));
	let anotherCluster = false;
	try {
		setupGithubVariable(repository.fullName, PREVIEW_TARGET_VARIABLE, audience, deployAction);
	} catch (error) {
		anotherCluster = error instanceof VariableNamesAnotherCluster;
		unfinished.push((error as Error).message);
	}
	let policyPending = actionsPolicy.pending;
	let policyUnknown = actionsPolicy.unknown;
	if (actionsPolicy.planned && workflowWritten && !anotherCluster) {
		const outcome = createActionsPolicy(repository, workflow, actionsPolicy.planned);
		policyPending = outcome !== 'allowed';
		policyUnknown = outcome === 'unknown' ? 'unread' : undefined;
	} else if (actionsPolicy.planned) {
		unfinished.push(
			anotherCluster
				? `The Actions event policy was not created, since ${PREVIEW_TARGET_VARIABLE} names another cluster, where the workflow's runs would deploy.`
				: missingBuild
					? `The Actions event policy was not created, since ${workflow} cannot deploy without ${buildWorkflow}.`
					: `The Actions event policy was not created, since it allows the events of the ${workflow} setup did not write.`
		);
	}
	const wroteStarter = Boolean(starter && workflowWritten);
	const starterFiles = deploysBuild ? `${workflow} and ${buildWorkflow}` : workflow;
	const previewCopy =
		policyPending && actionsPolicy.afterCommit
			? 'same'
			: kept !== undefined
				? (actionsPolicy.branchCopy ?? branchCopy(workflow, kept))
				: wroteStarter && starter
					? (actionsPolicy.branchCopy ?? branchCopy(workflow, starter))
					: 'same';
	if (previewCopy !== 'same' && !(wroteStarter && previewCopy === 'absent')) {
		reminders.push(
			previewCopy === 'absent'
				? `${workflow} is not on ${branch} yet: commit it there, since pull_request_target runs that copy.`
				: previewCopy === 'differs'
					? `${workflow} on ${branch} is not the copy in this checkout, and pull_request_target runs that one: commit this one there.`
					: `Setup could not read ${workflow} on ${branch}: make sure it is the copy in this checkout, which pull_request_target runs.`
		);
	}
	const unknownPolicy =
		policyUnknown &&
		`${policyUnknown === 'opted-out' ? 'With actions_policy=false, setup did not check' : 'Setup could not tell'} ` +
			`whether an Actions event policy allows pull_request_target for ${workflow}: GitHub blocks its runs unless one does, as above.`;
	const policyReminder = !policyPending
		? undefined
		: actionsPolicy.afterCommit
			? `Commit ${deploysBuild ? `${buildWorkflow} to ${branch}, and ${workflow}` : `${workflow} to ${branch}`} in place of the copy there, then run setup again to create its Actions event policy.${unknownPolicy ? ` ${unknownPolicy}` : ''}`
			: unknownPolicy
				? `${unknownPolicy}${wroteStarter ? ` Commit ${starterFiles} once one does.` : ''}`
				: wroteStarter
					? `Commit ${starterFiles} once an Actions event policy allows pull_request_target for ${deploysBuild ? workflow : 'it'}, as above: GitHub blocks its runs until then.`
					: `Previews start once an Actions event policy allows pull_request_target for ${workflow}, as above: GitHub blocks its runs until then.`;
	const credentialStep = wroteStarter || !starter ? credentialReminder : undefined;
	const closing = credentialStep ? [...reminders, credentialStep] : reminders;
	if (unfinished.length > 0) {
		unfinished.push(...closing);
		if (!credentialStep && wroteStarter && !(policyPending && actionsPolicy.afterCommit)) {
			unfinished.push(
				`Setup wrote ${starterFiles}: commit ${deploysBuild ? 'them' : 'it'} once the steps above are done${policyPending && !unknownPolicy ? `, and an Actions event policy allows pull_request_target for ${deploysBuild ? workflow : 'it'}` : ''}.`
			);
			if (unknownPolicy) unfinished.push(unknownPolicy);
		} else if (!credentialStep && policyReminder) {
			unfinished.push(policyReminder);
		}
		throw usageError(unfinished.join('\n'));
	}
	for (const line of closing) console.log(chalk.yellow(`  ${line}`));
	if (credentialStep) return;
	if (policyReminder) {
		console.log(chalk.yellow(`  ${policyReminder}`));
		return;
	}
	const commitStep = !wroteStarter
		? undefined
		: deploysBuild
			? `  Commit ${starterFiles} to ${branch}: pull_request_target runs ${workflow} from there, and a pull ` +
				`request reads ${buildWorkflow} from its merge with ${branch}, so one already open builds at its next push.`
			: `  Commit ${workflow} to ${branch}: pull_request_target runs it from there.`;
	if (actionsPolicy.visibilityUnknown) {
		if (commitStep) console.log(chalk.yellow(commitStep));
		console.log(
			chalk.yellow(
				`  If ${repository.fullName} is public, previews start once an Actions event policy allows pull_request_target for ${workflow}, as above.`
			)
		);
		return;
	}
	if (closing.length > 0) {
		if (commitStep) console.log(chalk.yellow(commitStep));
		return;
	}
	console.log(chalk.green(`✓ ${repository.fullName} can deploy previews of ${app} to ${audience}.`));
	if (commitStep) console.log(chalk.green(commitStep));
}

export function formatTeardown(response: any): string {
	const lines = [response?.message ?? 'Disabled previews.'];
	for (const drop of response?.dropped ?? []) {
		const outcome = drop.error ? `failed: ${drop.error}` : drop.componentRemoved ? 'dropped' : 'did not hold it';
		lines.push(`  ${drop.project}: ${drop.node} ${outcome}`);
	}
	if (response?.removed?.length) lines.push(`  Removed ${response.removed.join(', ')}.`);
	if (response?.inProgress?.length) {
		lines.push(
			`  Still deploying when previews were revoked: ${response.inProgress.join(', ')}. If one goes live, it is dropped ` +
				'when it expires, or by `harper preview drop`.'
		);
	}
	lines.push(
		'  The GitHub side stays as it is, including an Actions event policy setup created in a public repository, ' +
			'"Allow Harper previews (<workflow file>)": delete it in the repository\'s Settings > Actions > Policies.'
	);
	return lines.join('\n');
}

export async function previewTeardown(args: Record<string, any>): Promise<string> {
	const app = previewApp(args);
	const response: any = await cliOperations({ ...transportContext(args), operation: 'disable_previews', app }, true);
	return formatTeardown(response);
}
