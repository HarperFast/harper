// The GitHub Actions event policy `harper preview setup` creates for a public repository: from December 2, 2026,
// GitHub blocks `pull_request_target` there unless an Active event policy allows it for the workflow, and every Active
// event policy that applies to the workflow has to allow it.

import chalk from 'chalk';
import { spawnSync } from 'node:child_process';
import { posix } from 'node:path';
import _micromatch from 'micromatch';
import { promptYesNo } from '../utility/interactivePrompts.ts';
import { workflowTriggerEvents, type GithubRepository } from './deploySetupGithubActions.ts';

const { isMatch } = _micromatch;

export const ACTIONS_POLICY_DOCS = 'https://docs.github.com/actions/how-tos/administer/control-workflow-execution';
const API_VERSION_HEADER = 'X-GitHub-Api-Version: 2026-03-10';
const PULL_REQUEST_TARGET = 'pull_request_target';
const GH_TIMEOUT_MS = 15_000;
const POLICY_READ_MS = 60_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const PATTERN_CHARACTERS = /[*?[\]{}()!+@]/;

interface ActionsPolicyBody {
	name: string;
	enforcement: 'active';
	conditions: { workflow_path: { include: string[]; exclude: string[] } };
	rules: { type: 'restrict_action_events'; parameters: { allowed_events: string[] } }[];
}

type GhResult = { stdout: string } | { reason: string; status?: number };

function gh(args: string[], input?: string, timeout = GH_TIMEOUT_MS): GhResult {
	const result = spawnSync('gh', ['api', '--hostname', 'github.com', ...args], {
		encoding: 'utf8',
		timeout,
		input,
		stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
	});
	if (result.error) {
		const reason = (result.error as any).code === 'ENOENT' ? 'the gh CLI is not installed' : result.error.message;
		return { reason };
	}
	if (result.status !== 0) {
		return {
			status: Number(/HTTP (\d{3})/.exec(result.stderr)?.[1]) || undefined,
			reason: result.stderr.trim().split('\n')[0] || `gh exited with ${result.status ?? result.signal}`,
		};
	}
	return { stdout: result.stdout };
}

function policyFailure(result: { reason: string; status?: number }): string {
	return result.status === 403 || result.status === 404
		? `${result.reason}, which GitHub answers to an account that is not an admin of the repository`
		: result.reason;
}

const isRepositoryLevel = (policy: any) => (policy?.source_type ?? 'Repository') === 'Repository';

function policyLabel(policy: any): string {
	if (isRepositoryLevel(policy)) return `policy "${policy?.name}"`;
	return `${String(policy.source_type).toLowerCase()} policy "${policy?.name}"${policy.source ? ` (${policy.source})` : ''}`;
}

/** The list holds summaries; a policy's conditions and rules come from its own URL, under the scope that owns it. */
function readPolicyDetails(summary: any, timeout: number): { policy: any } | { reason: string } {
	const href = summary?._links?.self?.href;
	let path: string | undefined;
	try {
		const url = new URL(href);
		if (url.protocol === 'https:' && url.hostname === 'api.github.com') path = url.pathname.slice(1);
	} catch {}
	if (!path) return { reason: `GitHub did not link the details of ${policyLabel(summary)}` };
	const result = gh(['-H', API_VERSION_HEADER, path], undefined, timeout);
	if ('reason' in result)
		return { reason: `GitHub did not show the details of ${policyLabel(summary)} (${result.reason})` };
	try {
		return { policy: { ...summary, ...JSON.parse(result.stdout) } };
	} catch {
		return { reason: `GitHub answered the details of ${policyLabel(summary)} with something other than JSON` };
	}
}

function readActionsPolicies(repository: string): { policies: any[] } | { reason: string } {
	const summaries: any[] = [];
	let listed = false;
	const deadline = performance.now() + POLICY_READ_MS;
	const timeLeft = () => Math.floor(Math.min(GH_TIMEOUT_MS, deadline - performance.now()));
	const tooSlow = { reason: `reading them took over ${POLICY_READ_MS / 1000} seconds` };
	for (let page = 1; page <= MAX_PAGES && !listed; page++) {
		const timeout = timeLeft();
		if (timeout < 1) return tooSlow;
		const result = gh(
			['-H', API_VERSION_HEADER, `repos/${repository}/actions/policies?per_page=${PAGE_SIZE}&page=${page}`],
			undefined,
			timeout
		);
		if ('reason' in result) return { reason: policyFailure(result) };
		let body: any;
		try {
			body = JSON.parse(result.stdout);
		} catch {
			return { reason: 'GitHub answered with something other than JSON' };
		}
		if (!Array.isArray(body?.policies)) return { reason: 'GitHub answered without a list of policies' };
		summaries.push(...body.policies);
		// A page can come back shorter than asked, so the total decides when GitHub gives one.
		const total = Number.isSafeInteger(body.total_count) ? body.total_count : undefined;
		listed = total === undefined ? body.policies.length < PAGE_SIZE : summaries.length >= total;
		if (!listed && body.policies.length === 0) {
			return { reason: `GitHub listed ${summaries.length} of ${total} policies` };
		}
	}
	if (!listed) return { reason: `it lists more than ${MAX_PAGES * PAGE_SIZE} policies` };
	const policies: any[] = [];
	for (const summary of summaries) {
		const timeout = timeLeft();
		if (timeout < 1) return tooSlow;
		const details = readPolicyDetails(summary, timeout);
		if ('reason' in details) return details;
		policies.push(details.policy);
	}
	return { policies };
}

function readWorkflowOnBranch(
	repository: string,
	workflow: string,
	branch: string
): { content: string } | { absent: true } | { reason: string } {
	const path = workflow.split('/').map(encodeURIComponent).join('/');
	const result = gh([
		'-H',
		'Accept: application/vnd.github.raw+json',
		`repos/${repository}/contents/${path}?ref=${encodeURIComponent(branch)}`,
	]);
	if ('stdout' in result) return { content: result.stdout };
	if (result.status === 404) return { absent: true };
	return { reason: result.reason };
}

function readDefaultBranch(repository: string): { branch: string } | { reason: string } {
	const result = gh([`repos/${repository}`]);
	if ('reason' in result) return { reason: result.reason };
	try {
		const branch = JSON.parse(result.stdout)?.default_branch;
		if (typeof branch === 'string' && branch) return { branch };
	} catch {}
	return { reason: 'GitHub answered without one' };
}

const strings = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

const asPath = (pattern: string) => pattern.trim().replace(/^\.?\//, '');

/**
 * A pattern is read with micromatch, which can disagree with GitHub, so it may widen what a policy covers but never
 * narrows it: only the exact path excludes the file.
 */
function coverage(policy: any, workflow: string): 'every' | 'path' | 'pattern' | undefined {
	const paths = policy?.conditions?.workflow_path;
	const matches = (path: string) => PATTERN_CHARACTERS.test(path) && isMatch(workflow, path, { dot: true });
	const exclude = strings(paths?.exclude).map(asPath);
	if (exclude.includes(workflow)) return undefined;
	const include = strings(paths?.include).map(asPath);
	const covered =
		include.length === 0 || include.includes('~ALL')
			? 'every'
			: include.includes(workflow)
				? 'path'
				: include.some(matches)
					? 'pattern'
					: undefined;
	return covered && exclude.some(matches) ? 'pattern' : covered;
}

type PolicyPlan =
	| { action: 'create'; patternAllows: boolean }
	| { action: 'allowed'; by: string[] }
	| { action: 'conflict'; problems: string[]; patternAllows: boolean }
	| { action: 'unknown'; reason: string };

/**
 * Only an Active policy allows or blocks, and an event runs only if every Active event policy covering the file lists
 * it. One that covers the file only through a pattern can block but never counts as allowing. A policy someone made
 * for the file and turned off is theirs to change, so setup adds none beside it.
 */
function planActionsPolicy(policies: any[], repository: string, workflow: string, events: string[]): PolicyPlan {
	const blocking: string[] = [];
	const inactive: string[] = [];
	const unreadable: string[] = [];
	const allowing: string[] = [];
	let patternAllows = false;
	for (const policy of policies) {
		const covers = coverage(policy, workflow);
		if (!covers) continue;
		const active = policy?.enforcement === 'active';
		const ownedForFile = isRepositoryLevel(policy) && covers === 'path';
		if (!Array.isArray(policy?.rules)) {
			if (active || ownedForFile || (isRepositoryLevel(policy) && !policy?.conditions?.workflow_path)) {
				unreadable.push(policyLabel(policy));
			}
			continue;
		}
		const eventRules = policy.rules.filter((rule: any) => rule?.type === 'restrict_action_events');
		if (eventRules.length === 0) continue;
		const allows = (event: string) =>
			eventRules.every((rule: any) => strings(rule?.parameters?.allowed_events).includes(event));
		const through = covers === 'pattern' ? ', through a pattern,' : '';
		if (active && !allows(PULL_REQUEST_TARGET)) {
			blocking.push(
				isRepositoryLevel(policy)
					? `Policy "${policy.name}" is Active for ${workflow}${through} and its Restrict events leaves out ` +
							`pull_request_target: add pull_request_target to its allowed events${covers === 'path' ? '' : `, or exclude ${workflow} from it`}.`
					: `The ${policyLabel(policy)} is Active for ${workflow}${through} and its Restrict events leaves out ` +
							`pull_request_target: its owner has to allow pull_request_target for ${repository} and ${workflow}.`
			);
		} else if (active) {
			if (covers !== 'pattern') allowing.push(policyLabel(policy));
			else patternAllows = true;
		} else if (ownedForFile) {
			inactive.push(
				`Policy "${policy.name}" targets ${workflow} but is ${policy.enforcement === 'evaluate' ? 'in evaluate mode' : 'disabled'}, ` +
					`so it allows nothing. Make it Active with ${events.join(', ')} among its allowed events, or delete it and ` +
					'run setup again.'
			);
		}
	}
	if (blocking.length > 0) return { action: 'conflict', problems: blocking, patternAllows: false };
	if (unreadable.length > 0) {
		return { action: 'unknown', reason: `GitHub did not show the rules of ${unreadable.join(', ')}` };
	}
	if (allowing.length > 0) return { action: 'allowed', by: allowing };
	if (inactive.length > 0) return { action: 'conflict', problems: inactive, patternAllows };
	return { action: 'create', patternAllows };
}

function previewActionsPolicy(workflow: string, events: string[]): ActionsPolicyBody {
	return {
		name: `Allow Harper previews (${posix.basename(workflow)})`,
		enforcement: 'active',
		conditions: { workflow_path: { include: [workflow], exclude: [] } },
		rules: [{ type: 'restrict_action_events', parameters: { allowed_events: events } }],
	};
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

function createPolicyCommand(repository: string, body: ActionsPolicyBody): string {
	return (
		`printf '%s' ${shellQuote(JSON.stringify(body))} | gh api --hostname github.com --method POST ` +
		`-H ${shellQuote(API_VERSION_HEADER)} repos/${repository}/actions/policies --input -`
	);
}

function blockNotice(repository: string, isPrivate: boolean | undefined): string {
	return (
		`${isPrivate === false ? `${repository} is public:` : `If ${repository} is public:`} from December 2, 2026, ` +
		'GitHub Actions blocks pull_request_target in public repositories unless an Actions event policy allows it, ' +
		'and previews stop.'
	);
}

function manualSteps(repository: string, workflow: string): string {
	return (
		`  In the repository's Settings > Actions > Policies, make sure an Active policy targets only ${workflow} ` +
		'and its Restrict events allows pull_request_target, plus any other event that workflow runs on. ' +
		`An organization policy for it must target ${repository} too, and an organization or enterprise policy ` +
		'can still block it: Policy insights shows what was blocked.\n' +
		`  ${ACTIONS_POLICY_DOCS}`
	);
}

function printFallback(repository: GithubRepository, workflow: string, why: string, body?: ActionsPolicyBody): void {
	const lines = [`! ${blockNotice(repository.fullName, repository.private)}${why ? ` ${why}` : ''}`];
	lines.push(manualSteps(repository.fullName, workflow));
	if (body) {
		lines.push(`  Or, as an admin of ${repository.fullName}:\n  ${createPolicyCommand(repository.fullName, body)}`);
	}
	console.log(chalk.yellow(lines.join('\n')));
}

function printPlan(repository: GithubRepository, workflow: string, plan: PolicyPlan): void {
	if (plan.action === 'allowed') {
		console.log(
			chalk.green(
				`✓ The Actions event ${plan.by.join(', ')} on ${repository.fullName} already allows pull_request_target for ${workflow}.`
			)
		);
	} else if (plan.action === 'conflict') {
		console.log(
			chalk.yellow(
				`! ${blockNotice(repository.fullName, repository.private)} Setup created no policy:\n` +
					plan.problems.map((problem) => `  - ${problem}`).join('\n') +
					`\n  Policy insights, under Settings > Actions > Policies, shows what was blocked. ${ACTIONS_POLICY_DOCS}`
			)
		);
	} else if (plan.action === 'unknown') {
		printFallback(repository, workflow, `Setup created none: ${plan.reason}.`);
	}
}

const normalized = (content: string) => content.replace(/\r\n/g, '\n');

interface ActionsPolicySetup {
	repository: GithubRepository;
	workflow: string;
	/** What the checkout has at the workflow path, or the starter setup is about to write there. */
	checkoutWorkflow?: string;
	starterWorkflows: string[];
	/** The policy lowers GitHub's default protection for the file, so creating it takes a yes. */
	consent?: boolean;
	interactive: boolean;
}

/** The policy to create, and the copy of the workflow on the default branch that consent was given for. */
interface PlannedPolicy {
	body: ActionsPolicyBody;
	branch: string;
	live: string | undefined;
}

/** `unknown`: setup could not tell whether a policy allows the event, so neither success nor "blocked" is true. */
type PolicyOutcome = 'allowed' | 'blocked' | 'unknown';
const outcomeWithout = (plan: PolicyPlan): PolicyOutcome =>
	plan.action === 'unknown' || ('patternAllows' in plan && plan.patternAllows) ? 'unknown' : 'blocked';

/**
 * The policy lets every job in the file run on `pull_request_target`, and setup's workflow check covers only the jobs
 * that hold the preview identity, so setup creates one only for the starter it writes. It has to be what the default
 * branch runs, since `pull_request_target` runs that copy, or what it will run once committed when there is none yet.
 */
function verifiedEvents(
	setup: ActionsPolicySetup
):
	| { events: string[]; branch: string; live?: string; absent?: boolean }
	| { reason: string; afterCommit?: boolean; liveUnread?: boolean } {
	const { repository, workflow, checkoutWorkflow } = setup;
	if (PATTERN_CHARACTERS.test(workflow)) {
		return {
			reason: `Setup created none: a policy reads ${workflow} as a pattern, which can take in other workflows.`,
		};
	}
	if (checkoutWorkflow === undefined) return { reason: `Setup created none: it did not read ${workflow} here.` };
	if (!setup.starterWorkflows.some((starter) => normalized(starter) === normalized(checkoutWorkflow))) {
		return {
			reason:
				`Setup creates one only for the starter workflow it writes, since the policy lets every job in ${workflow} ` +
				"run on pull_request_target. Check that no job in it runs a pull request's code with the repository's " +
				'token or secrets before you allow the event.',
		};
	}
	const events = workflowTriggerEvents(checkoutWorkflow);
	if (!events?.includes(PULL_REQUEST_TARGET)) {
		return { reason: `Setup created none: ${workflow} does not run on pull_request_target.` };
	}
	const branch = repository.defaultBranch;
	if (!branch) return { reason: `Setup created none: it did not learn ${repository.fullName}'s default branch.` };
	const onBranch = readWorkflowOnBranch(repository.fullName, workflow, branch);
	if ('reason' in onBranch) {
		return {
			reason: `Setup could not read ${workflow} on ${branch} (${onBranch.reason}), so it created none.`,
			liveUnread: true,
		};
	}
	if ('absent' in onBranch) return { events, branch, absent: true };
	if (normalized(onBranch.content) !== normalized(checkoutWorkflow)) {
		return {
			reason:
				`Setup created none: ${workflow} on ${branch} is not the starter it writes. Either commit the starter there in ` +
				'its place and run setup again, or check every job of the copy there and create the policy yourself.',
			afterCommit: true,
		};
	}
	return { events, branch, live: normalized(onBranch.content) };
}

/**
 * Runs before anything changes. What the policies show (`pending`, `unknown`) is kept apart from whether setup may
 * create one (`planned`), which only a verified starter and consent allow; `live` and `afterCommit` describe the copy
 * on the default branch, which is the one pull_request_target runs.
 */
export async function prepareActionsPolicy(setup: ActionsPolicySetup): Promise<{
	planned?: PlannedPolicy;
	pending: boolean;
	unknown?: 'opted-out' | 'unread';
	afterCommit?: boolean;
	live?: 'absent' | 'differs' | 'unread';
	visibilityUnknown?: boolean;
}> {
	const { repository, workflow } = setup;
	if (repository.private === true) return { pending: false };
	if (repository.private !== false) {
		printFallback(repository, workflow, '');
		return { pending: false, visibilityUnknown: true };
	}
	if (setup.consent === false) {
		printFallback(repository, workflow, 'Setup did not check or create one (actions_policy=false).');
		return { pending: true, unknown: 'opted-out' };
	}
	const verified = verifiedEvents(setup);
	if ('reason' in verified && PATTERN_CHARACTERS.test(workflow)) {
		printFallback(repository, workflow, verified.reason);
		return { pending: true, unknown: 'unread' };
	}
	const read = readActionsPolicies(repository.fullName);
	if ('reason' in read) {
		printFallback(
			repository,
			workflow,
			`Setup could not read its Actions policies (${read.reason}), so it created none.`
		);
		return { pending: true, unknown: 'unread' };
	}
	const events =
		'events' in verified
			? verified.events
			: (setup.checkoutWorkflow !== undefined && workflowTriggerEvents(setup.checkoutWorkflow)) || [
					PULL_REQUEST_TARGET,
				];
	const plan = planActionsPolicy(read.policies, repository.fullName, workflow, events);
	const live =
		'reason' in verified
			? verified.afterCommit
				? 'differs'
				: verified.liveUnread
					? 'unread'
					: undefined
			: verified.absent
				? 'absent'
				: undefined;
	const onBranch = live ? { live: live as 'absent' | 'differs' | 'unread' } : {};
	if (plan.action !== 'create') {
		printPlan(repository, workflow, plan);
		const unknown = plan.action === 'unknown' || (plan.action === 'conflict' && plan.patternAllows);
		return { pending: plan.action !== 'allowed', ...(unknown && { unknown: 'unread' as const }), ...onBranch };
	}
	const missing = { pending: true, ...(plan.patternAllows && { unknown: 'unread' as const }), ...onBranch };
	if ('reason' in verified) {
		printFallback(repository, workflow, verified.reason);
		return { ...missing, afterCommit: verified.afterCommit };
	}
	const body = previewActionsPolicy(workflow, verified.events);
	if (repository.canAdminister === false) {
		printFallback(
			repository,
			workflow,
			`Setup created none: the gh account is not an admin of ${repository.fullName}, which a policy takes.`,
			body
		);
		return missing;
	}
	let consent: boolean | undefined = setup.consent;
	if (consent === undefined && setup.interactive) {
		consent = await promptYesNo({
			message:
				`${repository.fullName} is public, and from December 2, 2026 GitHub blocks pull_request_target there unless an ` +
				`Actions event policy allows it. Create one that lets only ${verified.events.join(', ')} start ${workflow}?`,
			default: true,
		});
	}
	if (consent !== true) {
		printFallback(
			repository,
			workflow,
			setup.consent === undefined && !setup.interactive
				? 'Setup creates the policy with actions_policy=true.'
				: 'Setup did not create one.',
			body
		);
		return missing;
	}
	console.log(chalk.gray(`Setup will create the Actions event policy "${body.name}" once previews are enabled.`));
	return {
		...missing,
		planned: { body, branch: verified.branch, live: verified.live },
	};
}

/** What the policies show once setup has tried to create one. */
export function createActionsPolicy(
	repository: GithubRepository,
	workflow: string,
	planned: PlannedPolicy
): PolicyOutcome {
	const { body } = planned;
	const events = body.rules[0].parameters.allowed_events;
	const replan = (): PolicyPlan | { readFailure: string } => {
		const read = readActionsPolicies(repository.fullName);
		if ('reason' in read) return { readFailure: read.reason };
		return planActionsPolicy(read.policies, repository.fullName, workflow, events);
	};
	const before = replan();
	if ('readFailure' in before) {
		const why = `Setup could not read its Actions policies again (${before.readFailure}), so it created none.`;
		printFallback(repository, workflow, why);
		return 'unknown';
	}
	if (before.action !== 'create') {
		printPlan(repository, workflow, before);
		return before.action === 'allowed' ? 'allowed' : outcomeWithout(before);
	}
	// The trust policies pin the default branch setup started with, and pull_request_target runs from the current one.
	const now = readDefaultBranch(repository.fullName);
	if ('reason' in now || now.branch !== planned.branch) {
		printFallback(
			repository,
			workflow,
			'reason' in now
				? `Setup created none: it could not read ${repository.fullName}'s default branch again (${now.reason}). Run setup again.`
				: `Setup created none: ${repository.fullName}'s default branch changed from ${planned.branch} to ${now.branch} ` +
						`while setup ran, and the trust policies pin ${planned.branch}. Run harper preview teardown, then setup again.`
		);
		return outcomeWithout(before);
	}
	// Consent covered the events of the copy read then; one changed since may run on others.
	const onBranch = readWorkflowOnBranch(repository.fullName, workflow, planned.branch);
	const live = 'content' in onBranch ? normalized(onBranch.content) : undefined;
	if ('reason' in onBranch || live !== planned.live) {
		printFallback(
			repository,
			workflow,
			`Setup created none: ${workflow} on ${planned.branch} ${'reason' in onBranch ? `could not be read again (${onBranch.reason})` : 'changed while setup ran'}. Run setup again.`
		);
		return outcomeWithout(before);
	}
	const result = gh(
		['-H', API_VERSION_HEADER, '--method', 'POST', `repos/${repository.fullName}/actions/policies`, '--input', '-'],
		JSON.stringify(body)
	);
	if ('stdout' in result) {
		console.log(
			chalk.green(
				`✓ Created the Actions event policy "${body.name}" on ${repository.fullName}: only ${events.join(', ')} can start ${workflow}.`
			) +
				chalk.gray(
					'\n  Another Active policy, here or in an organization or enterprise, can still block it: Policy insights, ' +
						'under Settings > Actions > Policies, shows what was blocked.'
				)
		);
		return 'allowed';
	}
	// A request that timed out or lost its connection may still have created it, and may yet, after this reads none.
	const after = replan();
	if (!('readFailure' in after) && after.action === 'allowed') {
		printPlan(repository, workflow, after);
		return 'allowed';
	}
	const why = `Setup could not create the policy (${policyFailure(result)}).`;
	const rejected = result.status !== undefined && result.status >= 400 && result.status < 500;
	if (!rejected || 'readFailure' in after || after.action !== 'create') {
		printFallback(
			repository,
			workflow,
			`${why} It may have been created anyway: look in Settings > Actions > Policies.`
		);
		return 'unknown';
	}
	printFallback(repository, workflow, why, body);
	return 'readFailure' in after ? outcomeWithout(before) : outcomeWithout(after);
}
