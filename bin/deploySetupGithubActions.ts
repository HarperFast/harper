'use strict';

// `harper deploy setup=true provider=github-actions`: the role, user and trust policy a GitHub Actions
// workflow needs to deploy with its OIDC identity token. Why it only creates, and how it keeps the
// policy matching the token, is in security/DESIGN.md (OIDC trusted publishing).

import chalk from 'chalk';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { prompts } from '../utility/interactivePrompts.ts';
import { cliOperations, resolveGitRepo } from './cliOperations.ts';
import { normalizeTarget } from './cliCredentials.ts';
import {
	GITHUB_ACTIONS_ISSUER,
	PREVIEW_TARGET_VARIABLE,
	buildWorkflowRef,
	canonicalWorkflowPath,
} from '../utility/previewIdentity.ts';
import {
	planIdentityReconcile,
	policyDifferences,
	policiesOverlap,
	roleDifference,
	sameAuthority,
	userDifference,
	type DesiredPolicy,
	type DesiredRole,
	type DesiredUser,
	type Reconcile,
} from '../security/ciIdentity.ts';

export {
	GITHUB_ACTIONS_ISSUER,
	buildWorkflowRef,
	canonicalWorkflowPath,
	policyDifferences,
	roleDifference,
	userDifference,
};
// `get_deployment` is how `harper deploy restart=rolling` waits for the other nodes; `get_job` is kept for workflows
// that still poll the activation job themselves. `registration_info` (which returns only Harper's version) is the
// CLI's check before a deploy: refused, the deploy still works, but the cluster logs a denial on every run.
export const CI_DEPLOY_OPERATIONS = ['deploy_component', 'get_deployment', 'get_job', 'registration_info'];
const DEFAULT_WORKFLOW = '.github/workflows/deploy.yaml';
const DEFAULT_BRANCH = 'main';
const DEFAULT_ENVIRONMENT = 'production';
// add_oidc_trust's id grammar (security/authn/oidc/trustPolicyOperations.ts).
const POLICY_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CHILD_PROCESS_TIMEOUT_MS = 15_000;
/** The hosts HarperFast/deploy-action lets an http:// target name (`src/inputs.ts`). */
const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;
const TARGET_VARIABLE = 'HARPER_CLI_TARGET';

function cliError(message: string): Error {
	return Object.assign(new Error(message), { statusCode: 400 });
}

export interface CiNames {
	role: string;
	user: string;
	policy: string;
}

/** The names Studio's GitHub Actions setup (HarperFast/studio#1788) must also use. */
export function deriveCiNames(component: string): CiNames {
	const names = {
		role: `${component}-ci-deploy`,
		user: `${component}-ci-deploy`,
		policy: `github-actions-${component}`,
	};
	if (!POLICY_ID_PATTERN.test(names.policy)) {
		throw cliError(`"${names.policy}" is not a valid trust policy id (1–128 letters, numbers, "_", "-" or ".").`);
	}
	return names;
}

/** An argument as typed: `branch=1.0` must stay "1.0", not become the number 1. */
export function rawStringArg(req: any, name: string): string | undefined {
	const raw = req._rawArgs?.[name];
	if (typeof raw === 'string') return raw.trim() || undefined;
	const value = req[name];
	if (value === undefined || value === null || value === '') return undefined;
	return String(value).trim() || undefined;
}

export interface WorkflowCheck {
	problems: string[];
	unverified: string[];
	/** What could hand the identity to a fork or to a PR's code, and could not be ruled out. */
	unsafe?: string[];
}

function asList(value: unknown): unknown[] {
	if (value === undefined || value === null) return [];
	return Array.isArray(value) ? value : [value];
}

const isExpression = (value: unknown) => typeof value === 'string' && value.includes('${{');
/** A mapping the file cannot read: an expression, or one with a key that is (it can supply or shadow any name). */
const opaqueMapping = (mapping: unknown) =>
	isExpression(mapping) || (!!mapping && typeof mapping === 'object' && Object.keys(mapping).some(isExpression));

/** GitHub's parser refuses a mapping with two keys that differ only in case, so there is at most one. */
function keyNamed(mapping: unknown, name: string): string | undefined {
	if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) return undefined;
	const wanted = name.toLowerCase();
	return Object.keys(mapping).find((key) => key.toLowerCase() === wanted);
}

function actionInput(step: any, name: string): unknown {
	const key = keyNamed(step?.with, name);
	return key === undefined ? undefined : step.with[key];
}

const environmentName = (job: any) => (typeof job?.environment === 'object' ? job.environment?.name : job?.environment);

/** A job's own `permissions` replace the workflow's; with neither, GitHub's defaults grant no identity token. */
function grantsIdToken(job: any, workflow: any): boolean {
	const permissions = job?.permissions ?? workflow?.permissions;
	if (permissions === 'write-all') return true;
	return typeof permissions === 'object' && permissions !== null && permissions['id-token'] === 'write';
}

function parseWorkflow(content: string): { workflow?: any; error?: string } {
	try {
		// Failsafe keeps every scalar as written: the default schema reads `branches: [1.0]` as the number 1.
		return { workflow: YAML.parse(content, { schema: 'failsafe' }) };
	} catch (error) {
		return { error: `it is not valid YAML: ${(error as Error).message}` };
	}
}

/**
 * Checks the workflow file against the branch and environment the policy will pin. A literal value
 * that disagrees is a problem — no run of that workflow could match the policy. A value this cannot
 * read (an expression, or no filter at all) is reported as unverified rather than assumed to match.
 */
export function checkWorkflowFile(content: string, branch: string, environment: string): WorkflowCheck {
	const problems: string[] = [];
	const unverified: string[] = [];
	const { workflow, error } = parseWorkflow(content);
	if (error) return { problems: [error], unverified };
	const triggers = workflow?.on;
	const push = triggers && typeof triggers === 'object' && !Array.isArray(triggers) ? triggers.push : undefined;
	const branches = asList(push?.branches);
	const otherTriggers =
		triggers && typeof triggers === 'object' && !Array.isArray(triggers)
			? Object.keys(triggers).filter((name) => !['push', 'pull_request', 'pull_request_target'].includes(name))
			: [];
	if (branches.length === 0) {
		unverified.push(`that it deploys from "${branch}" (it has no on.push.branches filter)`);
	} else if (!branches.includes(branch)) {
		// Entries are glob patterns; matching them is GitHub's job, so a pattern is only unverified.
		if (branches.some((entry) => isExpression(entry) || /[*?[!+]/.test(String(entry)))) {
			unverified.push(`that ${branches.join(', ')} matches "${branch}"`);
		} else if (otherTriggers.length > 0) {
			// A manual, scheduled or dispatched run can run on the branch the push filter leaves out.
			unverified.push(`that "${branch}" deploys: only ${otherTriggers.join(', ')} can run it there`);
		} else {
			problems.push(`it deploys on pushes to ${branches.join(', ')}, not "${branch}"`);
		}
	}
	checkEnvironmentJobs(workflow, environment, problems, unverified);
	return { problems, unverified };
}

function checkEnvironmentJobs(workflow: any, environment: string, problems: string[], unverified: string[]): void {
	const jobs: any[] = Object.values(workflow?.jobs ?? {});
	const environments = jobs.map(environmentName).filter((name) => name !== undefined && name !== null);
	const literal = environments.filter((name) => !isExpression(name));
	// A reusable workflow (`uses:`) can set the environment in the file it calls, out of sight here.
	const callsReusable = jobs.some((job: any) => typeof job?.uses === 'string');
	if (literal.includes(environment)) {
		if (!jobs.some((job: any) => environmentName(job) === environment && grantsIdToken(job, workflow))) {
			// The job that deploys may be a reusable workflow that sets the environment and permissions itself.
			if (callsReusable) {
				unverified.push(`that a job in the "${environment}" environment has \`permissions: id-token: write\``);
			} else {
				problems.push(
					`no job in the "${environment}" environment has \`permissions: id-token: write\`, so no run can request a token`
				);
			}
		}
		return;
	}
	if (environments.length === 0 && !callsReusable) {
		// GitHub omits the environment claim for a job with none, so the policy could never match.
		problems.push(`no job sets an environment, so no run's token carries "${environment}"`);
	} else if (literal.length > 0 && literal.length === environments.length && !callsReusable) {
		problems.push(`its jobs use environment ${literal.join(', ')}, not "${environment}"`);
	} else {
		unverified.push(`that a job runs in the "${environment}" environment`);
	}
}

function triggerEvents(triggers: unknown): { names: string[]; config: Record<string, any> } {
	if (typeof triggers === 'string') return { names: [triggers], config: {} };
	if (Array.isArray(triggers)) return { names: triggers.filter((name) => typeof name === 'string'), config: {} };
	if (triggers && typeof triggers === 'object') return { names: Object.keys(triggers), config: triggers };
	return { names: [], config: {} };
}

export function workflowTriggerEvents(content: string): string[] | undefined {
	const { workflow, error } = parseWorkflow(content);
	if (error) return undefined;
	const names = [...new Set(triggerEvents(workflow?.on).names)];
	return names.length > 0 ? names : undefined;
}

/** For a pattern compiled with `i`: GitHub reads context and property names ignoring case. */
function contextPath(context: string, ...properties: string[]): string {
	return context + properties.map((property) => String.raw`\s*(?:\.\s*${property}|\[\s*'${property}'\s*\])`).join('');
}

const HEAD_FULL_NAME = contextPath('github', 'event', 'pull_request', 'head', 'repo', 'full_name');
const BASE_REPOSITORY = `(?:${contextPath('github', 'repository')}|${contextPath('github', 'event', 'pull_request', 'base', 'repo', 'full_name')})`;
/**
 * A whole `&&` term that admits only same-repository pull requests. Not `head.repo.fork`: it describes the head
 * repository alone, so it is false for a PR from the root of the base's own fork network, and a deleted fork's null
 * head passes `!fork`.
 */
const SAME_REPOSITORY_TERM = new RegExp(
	`^(?:${HEAD_FULL_NAME}\\s*==\\s*${BASE_REPOSITORY}|${BASE_REPOSITORY}\\s*==\\s*${HEAD_FULL_NAME})$`,
	'i'
);

function withoutEnclosingParentheses(term: string): string {
	let text = term.trim();
	for (;;) {
		if (!text.startsWith('(') || !text.endsWith(')')) return text;
		let depth = 0;
		let quoted = false;
		const inner = text.slice(1, -1);
		for (const character of inner) {
			if (character === "'") quoted = !quoted;
			else if (!quoted) depth += character === '(' ? 1 : character === ')' ? -1 : 0;
			if (depth < 0) return text;
		}
		if (depth !== 0 || quoted) return text;
		text = inner.trim();
	}
}

/** The top-level `&&` terms of an expression; undefined when it has a top-level `||`. */
function conjuncts(expression: string): string[] | undefined {
	const terms: string[] = [];
	let depth = 0;
	let start = 0;
	let quoted = false;
	for (let index = 0; index < expression.length; index++) {
		const character = expression[index];
		if (character === "'") quoted = !quoted;
		if (quoted) continue;
		if (character === '(') depth++;
		else if (character === ')') depth--;
		else if (depth === 0 && expression.startsWith('||', index)) return undefined;
		else if (depth === 0 && expression.startsWith('&&', index)) {
			terms.push(expression.slice(start, index));
			start = index + 2;
			index++;
		}
	}
	terms.push(expression.slice(start));
	return terms.map(withoutEnclosingParentheses);
}

const PULL_REQUEST_HEAD =
	/head\.sha|head\.ref|head\.repo|head_ref|GITHUB_HEAD_REF|merge_commit_sha|refs\/pull\/|(?<![\w/])pull\/\S/;
// Also matched over a whole step, since `$( )` or a quote can put the verb on a later line than `git`.
const GIT_FETCHING_CODE = /\bgit\b.*\b(?:checkout|switch|fetch|pull|worktree|clone|reset)\b/s;
// Read over the whole step: a multi-line quote, a pipe or xargs carries a value onto a git line that shows none of it.
const DYNAMIC_INPUT = /[$`<|]|\bxargs\b/;
const COMMAND_ASSIGNMENTS =
	/(^|[;&|({]|\b(?:then|do|else|export|local|declare|readonly)\b)(?:\s*\w+=(?:"(?:[^"\\]|\\.)*"|'[^']*'|\$\{\{[^}]*\}\}|[^\s;&|"'])*)+/g;

// Any mention but a read counts: shell has more ways to set a variable than a list of them would hold.
function maySetVariable(script: string, variable: string): boolean {
	return new RegExp(String.raw`(?<!\$\{?[#!]?|env\.)\b${variable}\b`).test(script);
}

/**
 * Only a head the file shows outright counts: in the command itself, or in the `env:` value of a variable that no
 * script able to replace it touches. A shell assignment's scope and order are not read, so its value is unverified.
 */
function namesPullRequestHead(text: string, scopes: any[], earlierScripts: string, ownScript = ''): boolean {
	const command = text.replace(COMMAND_ASSIGNMENTS, '$1');
	if (PULL_REQUEST_HEAD.test(command)) return true;
	return [...command.matchAll(/\benv\.(\w+)|\$\{?(\w+)/g)].some(([, inExpression, inShell]) => {
		const variable = inExpression ?? inShell;
		// `${{ env.X }}` is filled in before the step's shell starts; an earlier step can still write X to GITHUB_ENV.
		if (maySetVariable(inExpression ? earlierScripts : `${earlierScripts}\n${ownScript}`, variable)) return false;
		const value = scopes.map((scope) => scope?.env?.[variable]).find((candidate) => candidate !== undefined);
		return value !== undefined && PULL_REQUEST_HEAD.test(String(value));
	});
}

/**
 * A `git` fetch or checkout in a step that takes any input is unverified rather than resolved: reading shell has no end,
 * and the operator can vouch for it with `allow_unverified=true`.
 */
function checkPullRequestCheckout(name: string, job: any, workflow: any, problems: string[], unsafe: string[]): void {
	if (typeof job?.uses === 'string') {
		unsafe.push(`that the reusable workflow job "${name}" calls never checks out the pull request's head`);
		return;
	}
	// A step sees what the entries before its own top-level one wrote: a group's steps run alongside each other.
	const steps: any[] = [];
	const seesScriptsBefore: number[] = [];
	for (const entry of asList(job?.steps) as any[]) {
		const start = steps.length;
		for (const step of everyStep([entry])) {
			steps.push(step);
			seesScriptsBefore.push(start);
		}
	}
	const scripts = steps.map((step) => (typeof step?.run === 'string' ? step.run : ''));
	const headCheckout =
		`job "${name}" holds an identity token and a step checks out the pull request's head, so a PR's code would ` +
		'run with the preview identity';
	for (const [index, step] of steps.entries()) {
		const scopes = [step, job, workflow];
		const earlierScripts = scripts.slice(0, seesScriptsBefore[index]).join('\n');
		if (typeof step?.uses === 'string' && /^actions\/checkout@/i.test(step.uses.trim())) {
			for (const field of ['ref', 'repository']) {
				const value = actionInput(step, field);
				if (value === undefined) continue;
				if (namesPullRequestHead(String(value), scopes, earlierScripts)) {
					problems.push(
						`job "${name}" holds an identity token and checks out the pull request's head (${field}: ${value}), so a ` +
							`PR's code would run with the preview identity`
					);
				} else if (isExpression(value)) {
					unsafe.push(`that job "${name}"'s checkout ${field} (${value}) is not the pull request's head`);
				}
			}
		}
		if (typeof step?.run !== 'string') continue;
		const lines = step.run.replace(/\\\r?\n\s*/g, ' ').split('\n');
		if (lines.some((line: string) => /\bgh\s+pr\s+checkout\b/.test(line))) {
			problems.push(headCheckout);
			continue;
		}
		const gitLines = lines.filter((line: string) => GIT_FETCHING_CODE.test(line));
		if (gitLines.some((line: string) => namesPullRequestHead(line, scopes, earlierScripts, step.run))) {
			problems.push(headCheckout);
		} else if (DYNAMIC_INPUT.test(step.run) && GIT_FETCHING_CODE.test(step.run)) {
			const named = gitLines.length > 0 ? gitLines : lines.filter((line: string) => /\bgit\b/.test(line));
			for (const line of named) {
				unsafe.push(`that \`${line.trim()}\` in job "${name}" does not check out the pull request's head`);
			}
		}
	}
}

function jobCondition(job: any): string {
	return typeof job?.if === 'string'
		? job.if
				.replace(/\$\{\{|\}\}/g, ' ')
				.replace(/\s+/g, ' ')
				.trim()
		: '';
}

/**
 * Fork PRs run `pull_request_target` with the base repository's identity, and no token claim names the head repository,
 * so a job's condition is the only gate. Only a whole `&&` term that admits same-repository pull requests counts, or a
 * needed job with one when the condition has no status function: any of them, `success()` included, lets a job run
 * past a needed job being skipped.
 */
function excludesForks(name: string, jobs: Record<string, any>, seen = new Set<string>()): boolean {
	if (seen.has(name)) return false;
	seen.add(name);
	const condition = jobCondition(jobs[name]);
	if (conjuncts(withoutEnclosingParentheses(condition))?.some((term) => SAME_REPOSITORY_TERM.test(term))) return true;
	if (/\b(?:always|failure|cancelled|success)\s*\(/i.test(condition)) return false;
	return asList(jobs[name]?.needs).some((needed) => excludesForks(String(needed), jobs, seen));
}

function checkSameRepositoryCondition(
	name: string,
	jobs: Record<string, any>,
	problems: string[],
	unsafe: string[]
): void {
	if (excludesForks(name, jobs)) return;
	const condition = jobCondition(jobs[name]);
	if (/head\.repo/.test(condition) || asList(jobs[name]?.needs).length > 0) {
		unsafe.push(`that job "${name}" excludes fork pull requests`);
		return;
	}
	problems.push(
		`job "${name}" runs for pull requests from forks: add \`if: github.event.pull_request.head.repo.full_name == ` +
			'github.repository` to it'
	);
}

const ACTION = contextPath('github', 'event', 'action');
const ACTION_IS_CLOSED = new RegExp(`^(?:${ACTION}\\s*==\\s*'closed'|'closed'\\s*==\\s*${ACTION})$`, 'i');
const ACTION_IS_NOT_CLOSED = new RegExp(`^(?:${ACTION}\\s*!=\\s*'closed'|'closed'\\s*!=\\s*${ACTION})$`, 'i');
const PREVIEW_TARGET = contextPath('vars', PREVIEW_TARGET_VARIABLE);
/**
 * True on every run once setup has finished, since setup ends only with this variable set to the cluster's target. A
 * workflow, like create-harper's, can test it to stay dormant until then.
 */
const TARGET_VARIABLE_IS_SET = new RegExp(
	`^(?:${PREVIEW_TARGET}(?:\\s*!=\\s*'')?|''\\s*!=\\s*${PREVIEW_TARGET})$`,
	'i'
);

/** Undefined when a condition says more than that the job runs for a closed same-repository pull request. */
function runsOnClose(name: string, jobs: Record<string, any>, path = new Set<string>()): boolean | undefined {
	if (path.has(name) || !jobs[name]) return undefined;
	const condition = jobCondition(jobs[name]);
	if (condition) {
		const terms = conjuncts(withoutEnclosingParentheses(condition));
		if (terms?.some((term) => ACTION_IS_NOT_CLOSED.test(term))) return false;
		const readable = (term: string) =>
			ACTION_IS_CLOSED.test(term) || SAME_REPOSITORY_TERM.test(term) || TARGET_VARIABLE_IS_SET.test(term);
		if (!terms?.every(readable)) return undefined;
	}
	// With no status function in the condition, a needed job that is skipped skips this one.
	let runs: boolean | undefined = true;
	for (const needed of asList(jobs[name]?.needs)) {
		const neededRuns = runsOnClose(String(needed), jobs, new Set(path).add(name));
		if (neededRuns === false) return false;
		if (neededRuns === undefined) runs = undefined;
	}
	return runs;
}

/** A closed PR's preview lasts until it expires unless a job drops it, and `closed` is not a default event type. */
function checkCleanupPath(workflow: any, filter: any, cleanupEnvironment: string, unverified: string[]): void {
	const jobs: Record<string, any> = workflow?.jobs ?? {};
	const cleanupJobs = Object.keys(jobs).filter((name) => environmentName(jobs[name]) === cleanupEnvironment);
	const dropped = "that a closed pull request's preview is dropped before it expires";
	if (cleanupJobs.length === 0) {
		unverified.push(`${dropped}, since no job here runs in "${cleanupEnvironment}"`);
		return;
	}
	if (!asList(filter?.types).includes('closed')) {
		unverified.push(`${dropped}, since its pull_request_target types leave out closed`);
		return;
	}
	const runs = cleanupJobs.map((name) => runsOnClose(name, jobs));
	if (runs.includes(true)) return;
	const named = (names: string[]) => names.map((name) => `job "${name}"`).join(' or ');
	const unknown = cleanupJobs.filter((_, index) => runs[index] === undefined);
	unverified.push(
		unknown.length > 0
			? `that ${named(unknown)} runs when a pull request closes, which is what drops its preview before it expires`
			: `${dropped}, since ${named(cleanupJobs)} does not run when a pull request closes`
	);
}

/**
 * Checks a `pull_request_target` preview workflow against the policies `enable_previews` writes: what can never match
 * them is a problem, and so is what would hand a fork, or a PR's own code, the preview identity.
 */
export function checkPreviewWorkflowFile(
	content: string,
	branch: string,
	environment: string,
	cleanupEnvironment: string
): WorkflowCheck {
	const problems: string[] = [];
	const unverified: string[] = [];
	const unsafe: string[] = [];
	const { workflow, error } = parseWorkflow(content);
	if (error) return { problems: [error], unverified, unsafe };
	const { names, config } = triggerEvents(workflow?.on);
	if (!names.includes('pull_request_target')) {
		problems.push(`it has no pull_request_target trigger, so no run's token carries event_name pull_request_target`);
	} else {
		const filter = config.pull_request_target;
		const branches = asList(filter?.branches);
		if (branches.length > 0 && !branches.includes(branch)) {
			if (branches.some((entry) => isExpression(entry) || /[*?[!+]/.test(String(entry)))) {
				unverified.push(`that ${branches.join(', ')} matches "${branch}"`);
			} else {
				problems.push(`it runs only for pull requests into ${branches.join(', ')}, not "${branch}"`);
			}
		}
		if (asList(filter?.['branches-ignore']).includes(branch)) {
			problems.push(`its branches-ignore filter leaves out pull requests into "${branch}"`);
		}
		checkCleanupPath(workflow, filter, cleanupEnvironment, unverified);
	}
	checkEnvironmentJobs(workflow, environment, problems, unverified);
	const jobs: Record<string, any> = workflow?.jobs ?? {};
	for (const [name, job] of Object.entries<any>(jobs)) {
		const environmentOfJob = environmentName(job);
		if (environmentOfJob === cleanupEnvironment && !grantsIdToken(job, workflow) && typeof job?.uses !== 'string') {
			problems.push(`job "${name}" runs in "${cleanupEnvironment}" without \`permissions: id-token: write\``);
		}
		if (!grantsIdToken(job, workflow) && typeof job?.uses !== 'string') continue;
		checkPullRequestCheckout(name, job, workflow, problems, unsafe);
		checkSameRepositoryCondition(name, jobs, problems, unsafe);
	}
	return { problems, unverified, unsafe };
}

export interface DesiredRecords {
	role: DesiredRole;
	user: DesiredUser;
	policy: DesiredPolicy;
}

export type { Reconcile };

export interface ReconcilePlan {
	role: Reconcile;
	user: Reconcile;
	policy: Reconcile;
	conflicts: string[];
}

function rivalPolicyProblem(policies: any[], wanted: DesiredPolicy): string | undefined {
	const rival = policies.find(
		(policy) =>
			policy?.id !== wanted.id &&
			policy?.enabled !== false &&
			policy?.exchangeable !== false &&
			policiesOverlap(policy, wanted) &&
			!sameAuthority(policy, wanted)
	);
	if (!rival) return undefined;
	return (
		`Trust policy "${rival.id}", for user "${rival.user}", can match the same runs, and the exchange refuses a run two ` +
		'policies give different users or operations. Give this component its own workflow (workflow=) or ' +
		'environment (environment=), or drop that policy if this identity should deploy from those runs instead.'
	);
}

export function planReconcile(
	existing: { roles: any[]; users: any[]; policies: any[] },
	desired: DesiredRecords
): ReconcilePlan {
	const plan = planIdentityReconcile(
		existing,
		{ role: desired.role, user: desired.user, policies: [desired.policy] },
		(id) => `If it should be replaced, drop it with \`harper drop_oidc_trust id=${id}\` and run setup again.`
	);
	const rival = rivalPolicyProblem(existing.policies, desired.policy);
	if (rival) plan.conflicts.push(rival);
	return { role: plan.role, user: plan.user, policy: plan.policies[0], conflicts: plan.conflicts };
}

interface RepositoryInfo {
	id: string;
	fullName: string;
	defaultBranch?: string;
	private?: boolean;
	/** Whether the account that looked it up can push; GitHub reports it only to a signed-in caller. */
	canPush?: boolean;
	canAdminister?: boolean;
}

function isPrivateRepository(data: any): boolean | undefined {
	if (data.visibility === 'public') return false;
	if (data.visibility === 'private' || data.visibility === 'internal') return true;
	return data.private === true ? true : undefined;
}

function parseRepositoryResponse(body: unknown): RepositoryInfo | undefined {
	const data = body as any;
	if (!Number.isSafeInteger(data?.id) || data.id <= 0 || typeof data?.full_name !== 'string') return undefined;
	return {
		id: String(data.id),
		fullName: data.full_name,
		defaultBranch: typeof data.default_branch === 'string' ? data.default_branch : undefined,
		private: isPrivateRepository(data),
		canPush: data.permissions ? data.permissions.push === true || data.permissions.admin === true : undefined,
		canAdminister: data.permissions ? data.permissions.admin === true : undefined,
	};
}

/** `gh` (which can see a private repository) first, then the public API; both bound to github.com. */
async function lookupRepository(repository: string): Promise<RepositoryInfo | undefined> {
	const gh = spawnSync('gh', ['api', '--hostname', 'github.com', `repos/${repository}`], {
		encoding: 'utf8',
		timeout: CHILD_PROCESS_TIMEOUT_MS,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	if (gh.status === 0) {
		try {
			const info = parseRepositoryResponse(JSON.parse(gh.stdout));
			if (info) return info;
		} catch {}
	}
	try {
		const response = await fetch(`https://api.github.com/repos/${repository}`, {
			// GitHub refuses a request with no User-Agent; Node's default (`node`) satisfies it, but don't rely on that.
			headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'harper-cli' },
			signal: AbortSignal.timeout(CHILD_PROCESS_TIMEOUT_MS),
		});
		if (response.ok) return parseRepositoryResponse(await response.json());
	} catch {}
	return undefined;
}

function gitTopLevel(): string {
	const result = spawnSync('git', ['rev-parse', '--show-toplevel'], {
		encoding: 'utf8',
		timeout: CHILD_PROCESS_TIMEOUT_MS,
		stdio: ['ignore', 'pipe', 'ignore'],
	});
	return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : process.cwd();
}

async function resolveRepository(req: any, interactive: boolean): Promise<string> {
	let repository = rawStringArg(req, 'repo');
	if (!repository) {
		let detected: string | undefined;
		try {
			detected = resolveGitRepo();
		} catch {}
		if (interactive) {
			repository = (
				await prompts.input({ message: 'GitHub repository that deploys (owner/name):', default: detected })
			)?.trim();
		} else {
			repository = detected;
		}
	}
	if (!repository || !REPO_PATTERN.test(repository)) {
		throw cliError(`Pass the GitHub repository as repo=<owner>/<name>${repository ? ` (got "${repository}")` : ''}.`);
	}
	return repository;
}

async function resolveRepositoryId(req: any, info: RepositoryInfo | undefined, interactive: boolean): Promise<string> {
	let id = rawStringArg(req, 'repository_id') ?? info?.id;
	if (!id && interactive) {
		id = (
			await prompts.input({
				message: "Couldn't look the repository up. Its numeric id (gh api repos/<owner>/<name> --jq .id):",
			})
		)?.trim();
	}
	if (!id || !/^[1-9]\d*$/.test(id)) {
		throw cliError(
			`Couldn't determine the repository's numeric id${id ? ` ("${id}" is not one)` : ''}. Sign in with \`gh auth login\`, ` +
				'or pass repository_id=<id> (gh api repos/<owner>/<name> --jq .id).'
		);
	}
	return id;
}

export type VariableState =
	{ state: 'absent' } | { state: 'set'; value: string } | { state: 'unknown'; reason: string };

function readGithubVariable(repository: string, name: string): VariableState {
	const result = spawnSync(
		'gh',
		['api', '--hostname', 'github.com', `repos/${repository}/actions/variables/${name}`, '--jq', '.value'],
		{ encoding: 'utf8', timeout: CHILD_PROCESS_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] }
	);
	if (result.error) {
		return {
			state: 'unknown',
			reason: (result.error as any).code === 'ENOENT' ? 'the gh CLI is not installed' : result.error.message,
		};
	}
	if (result.status === 0) return { state: 'set', value: result.stdout.trim() };
	if (/HTTP 404/.test(result.stderr)) return { state: 'absent' };
	return { state: 'unknown', reason: result.stderr.trim() || `gh exited with ${result.status}` };
}

/** A target can carry `user:password@`, with or without a scheme; the value is printed, so that part is dropped. */
export function withoutCredentials(value: string): string {
	try {
		// The URL parser finds userinfo in spellings the pattern below misses, such as `https:///user:password@host`.
		const url = new URL(value);
		if (url.username || url.password) {
			url.username = '';
			url.password = '';
			return url.href;
		}
	} catch {}
	// To the last `@` of the authority, as the URL parser reads it: a password can hold one too.
	return value.replace(/^((?:[a-z][a-z0-9+.-]*:)?\/\/)?[^/?#]*@/i, '$1');
}

/**
 * Like the cluster records, the variable is only created: one that already points at another cluster
 * is how this repository deploys today, and replacing it would move every run of every workflow that
 * reads it. An unreadable variable is left alone too, since it may hold a value.
 */
export function variableAction(current: VariableState, audience: string): 'keep' | 'set' | 'conflict' | 'unknown' {
	if (current.state === 'absent') return 'set';
	if (current.state === 'unknown') return 'unknown';
	let normalized: string | undefined;
	try {
		normalized = normalizeTarget(current.value);
	} catch {}
	return normalized === audience ? 'keep' : 'conflict';
}

/** POST only creates (`gh variable set` would replace), so a variable written since the read is not overwritten. */
function createGithubVariable(repository: string, name: string, value: string): { ok: boolean; reason?: string } {
	const result = spawnSync(
		'gh',
		[
			'api',
			'--hostname',
			'github.com',
			'-X',
			'POST',
			`repos/${repository}/actions/variables`,
			'-f',
			`name=${name}`,
			'-f',
			`value=${value}`,
		],
		{ encoding: 'utf8', timeout: CHILD_PROCESS_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] }
	);
	if (result.error) {
		return {
			ok: false,
			reason: (result.error as any).code === 'ENOENT' ? 'the gh CLI is not installed' : result.error.message,
		};
	}
	if (result.status !== 0) return { ok: false, reason: result.stderr.trim() || `gh exited with ${result.status}` };
	return { ok: true };
}

/**
 * The target the setup operations go to, from the response to a first operation sent there. A target from a saved
 * login can change if someone runs `harper login` during setup, so it is pinned; an explicit or environment target
 * can't, and pinning it would drop credentials in its userinfo.
 */
export async function resolveSetupTarget(
	transport: any,
	probe: Record<string, unknown>
): Promise<{ response: any; audience: string }> {
	const response: any = await cliOperations({ ...transport, ...probe }, true);
	const resolvedTarget: string | undefined = response?.resolvedTarget;
	if (!resolvedTarget) {
		throw cliError(
			'GitHub Actions setup needs a remote cluster: pass target=<url>, set HARPER_CLI_TARGET, or run `harper login <url>` first.'
		);
	}
	if (!transport.target && !process.env.HARPER_CLI_TARGET && !process.env.CLI_TARGET) {
		transport.target = resolvedTarget;
	}
	return { response, audience: normalizeTarget(resolvedTarget) };
}

export interface GithubRepository {
	repository: string;
	/** As GitHub spells it, which is what workflow_ref carries; the name as given when it was not looked up. */
	fullName: string;
	repositoryId: string;
	defaultBranch?: string;
	private?: boolean;
	lookedUp: boolean;
	canPush?: boolean;
	canAdminister?: boolean;
}

export async function resolveGithubRepository(
	req: any,
	interactive: boolean,
	notes: string[]
): Promise<GithubRepository> {
	const repository = await resolveRepository(req, interactive);
	// Looked up even when repository_id= is given: GitHub's spelling of the name is what workflow_ref
	// carries, and the claim is compared exactly.
	const info = await lookupRepository(repository);
	const repositoryId = await resolveRepositoryId(req, info, interactive);
	if (info && info.id !== repositoryId) {
		throw cliError(`${info.fullName} has id ${info.id}, not ${repositoryId}.`);
	}
	const fullName = info?.fullName ?? repository;
	if (!info) {
		notes.push(
			`The repository name was not looked up, so its casing was not verified: workflow_ref is compared exactly, ` +
				`so "${fullName}" must be spelled as GitHub spells it.`
		);
	}
	return {
		repository,
		fullName,
		repositoryId,
		defaultBranch: info?.defaultBranch,
		private: info?.private,
		lookedUp: info !== undefined,
		canPush: info?.canPush,
		canAdminister: info?.canAdminister,
	};
}

/**
 * The workflow file as this checkout has it, when the checkout is of `repository`: a workflow file is only evidence
 * about the repository it was checked out from. Undefined, with a note saying why, otherwise.
 */
export function readCheckoutWorkflow(
	repository: GithubRepository,
	workflow: string,
	notes: string[]
): { path: string; content?: string } | undefined {
	let checkoutRepository: string | undefined;
	try {
		checkoutRepository = resolveGitRepo();
	} catch {}
	const isTargetCheckout = [repository.fullName, repository.repository].some(
		(name) => checkoutRepository?.toLowerCase() === name.toLowerCase()
	);
	if (!isTargetCheckout) {
		notes.push(
			`This checkout is ${checkoutRepository ?? 'not a GitHub repository'}, not ${repository.fullName}, so ${workflow} was not checked.`
		);
		return undefined;
	}
	const path = join(gitTopLevel(), workflow);
	if (!existsSync(path)) return { path };
	try {
		return { path, content: readFileSync(path, 'utf8') };
	} catch (error) {
		throw cliError(`Couldn't read ${workflow}: ${(error as Error).message}`);
	}
}

/** Permission to create the variable shows only when it is created. */
export function assertGithubVariableSettable(
	repository: GithubRepository,
	name: string,
	audience: string,
	allowUnverified: boolean,
	/** Set when the variable reaches HarperFast/deploy-action, which takes less than the CLI does: says how. */
	deployAction?: string
): void {
	const { fullName, canPush } = repository;
	let current = readGithubVariable(fullName, name);
	// GitHub also answers 404 to a caller that cannot see a repository's variables, not only for one that is not there.
	if (current.state === 'absent' && canPush !== true) {
		current = {
			state: 'unknown',
			reason: `GitHub answered 404, which shows it is unset only to an account that can push to ${fullName}`,
		};
	}
	const action = variableAction(current, audience);
	if (action === 'conflict') {
		throw cliError(
			`The ${name} variable on ${fullName} is ${withoutCredentials((current as { value: string }).value)}, so its ` +
				`workflows deploy there. To deploy to ${audience} instead, set it with:\n` +
				`  gh variable set ${name} --repo ${fullName} --body ${audience}\nNothing was changed.`
		);
	}
	if (action === 'keep' && deployAction && !deployActionTakes((current as { value: string }).value)) {
		throw cliError(
			`${untakenTarget(name, fullName, (current as { value: string }).value, audience, deployAction)}\nNothing was changed.`
		);
	}
	if (action === 'unknown' && !allowUnverified) {
		throw cliError(
			`Setup could not read the ${name} variable on ${fullName} (${(current as { reason: string }).reason}). Fix that, ` +
				'or pass allow_unverified=true to set it yourself afterwards. Nothing was changed.'
		);
	}
}

function untakenTarget(name: string, fullName: string, value: string, audience: string, deployAction: string): string {
	return (
		`The ${name} variable on ${fullName} names this cluster as ${withoutCredentials(value)}, but ${deployAction}, ` +
		'which takes only a URL, https:// unless the host is a loopback address, with no user or password in it. ' +
		`Set it with:\n  gh variable set ${name} --repo ${fullName} --body ${audience}`
	);
}

/** Thrown once setup has found the variable naming another cluster, which is where the workflow's runs then go. */
export class VariableNamesAnotherCluster extends Error {
	statusCode = 400;
}

// A GitHub-hosted runner carries only its image label. Any other selector, or a label not listed here, reads as unknown,
// which degrades a verdict that turns on the OS to a "Not verified" note, never a refusal.
// The labels are the actions/runner-images README's, plus the larger-runner sizes of its macOS images.
const WINDOWS_IMAGES = new Set([
	'windows-latest',
	'windows-2022',
	'windows-2025',
	'windows-2025-vs2026',
	'windows-11-arm',
	'windows-11-vs2026-arm',
]);
const LINUX_OR_MACOS_IMAGES = new Set([
	'ubuntu-latest',
	'ubuntu-slim',
	'ubuntu-22.04',
	'ubuntu-24.04',
	'ubuntu-26.04',
	'ubuntu-22.04-arm',
	'ubuntu-24.04-arm',
	'ubuntu-26.04-arm',
	'macos-latest',
	'macos-latest-large',
	'macos-latest-xlarge',
	'macos-15',
	'macos-15-large',
	'macos-15-xlarge',
	'macos-15-intel',
	'macos-26',
	'macos-26-large',
	'macos-26-xlarge',
	'macos-26-intel',
	'xcode-27',
	'xcode-27-xlarge',
]);

/** Windows runners read env names ignoring case, Linux and macOS ones exactly (`VarUtil.EnvironmentVariableKeyComparer`). */
function envNamesIgnoreCase(job: any): boolean | undefined {
	const runsOn = job?.['runs-on'];
	const [label, ...others] = Array.isArray(runsOn) ? runsOn : [runsOn];
	if (others.length > 0 || typeof label !== 'string') return undefined;
	const image = label.toLowerCase();
	return WINDOWS_IMAGES.has(image) ? true : LINUX_OR_MACOS_IMAGES.has(image) ? false : undefined;
}

const exactKey = (mapping: unknown, name: string) =>
	mapping && typeof mapping === 'object' && Object.hasOwn(mapping, name) ? name : undefined;

/**
 * The revisions the starter workflow has pinned (v1.0.1, v1.1.0). Both are composite actions whose one nested action,
 * actions/setup-node@949feb2, has no pre hook either, and both take the same `target` (https, or http to a loopback
 * host, no userinfo). Add a revision here only after reading that neither it nor an action it runs has a pre hook, and
 * that it takes the same target. Keep it in step with `DEPLOY_ACTION` and
 * `EARLIER_DEPLOY_ACTIONS` in `previewSetup.ts`: a pin missing here only turns the proof into a "Not verified" note.
 */
const PINNED_DEPLOY_ACTIONS = new Set([
	'harperfast/deploy-action@a4a8af4e47add946657310b546f9e483d44b5cc5',
	'harperfast/deploy-action@d4abfe2dc005ddc3a2466695daac2836dbb8836b',
]);

// Of the step kinds (`steps-item` in actions/languageservices' workflow schema), these run no action. An entry of any
// other shape, or a `parallel` whose steps are not a list, may hold one, so no proof may look past it.
const ACTIONLESS_STEP_KEYS = ['run', 'wait', 'wait-all', 'cancel'];
const mayHoldAction = (step: any) =>
	step !== null && typeof step === 'object' && !('uses' in step) && !ACTIONLESS_STEP_KEYS.some((key) => key in step);

/**
 * A group that holds itself through a YAML alias stays an entry of its own, which `mayHoldAction` then counts as able
 * to hold any action, so no proof is drawn from steps it could not list.
 */
function everyStep(steps: unknown[], enclosing = new Set<unknown>()): any[] {
	enclosing.add(steps);
	const flat = steps.flatMap((step: any) =>
		Array.isArray(step?.parallel) && !enclosing.has(step.parallel) ? everyStep(step.parallel, enclosing) : [step]
	);
	enclosing.delete(steps);
	return flat;
}

const literallyFalse = (entry: any) => /^false$/i.test(withoutEnclosingParentheses(jobCondition(entry)));
const isDeployAction = (step: any) =>
	typeof step?.uses === 'string' && /^HarperFast\/deploy-action@/i.test(step.uses.trim());
const isPinnedDeployAction = (step: any) =>
	typeof step?.uses === 'string' && PINNED_DEPLOY_ACTIONS.has(step.uses.trim().toLowerCase());

/**
 * Whether a step of the workflow runs HarperFast/deploy-action with the variable, unchanged, as its `target`: the
 * whole input is one expression naming it, or naming an `env` entry of the step, job or workflow that is. A job or
 * step whose condition is literally false never runs. Undefined when the file cannot settle it: any other expression,
 * the runner's OS deciding the env name's case, or an inherited env entry something running first could rewrite.
 */
export function passesTargetToDeployAction(content: string, name: string): boolean | undefined {
	const { workflow } = parseWorkflow(content);
	const variable = new RegExp(String.raw`^\s*vars\s*(?:\.\s*${name}|\[\s*'${name}'\s*\])\s*$`, 'i');
	const otherVariable = /^\s*vars\s*(?:\.\s*\w+|\[\s*'[^']*'\s*\])\s*$/i;
	const envEntry = /^\s*env\s*(?:\.\s*([A-Za-z_][\w-]*)|\[\s*'([^']+)'\s*\])\s*$/i;
	const passes = (
		value: unknown,
		scopes: any[],
		keyOf: typeof exactKey,
		inheritedHolds: boolean,
		ownScope = true
	): boolean | undefined => {
		if (!isExpression(value)) return false;
		const whole = /^\s*\$\{\{([\s\S]*?)\}\}\s*$/.exec(value as string)?.[1];
		if (whole === undefined) return undefined;
		const expression = withoutEnclosingParentheses(whole);
		if (variable.test(expression)) return true;
		const [, dotted, bracketed] = envEntry.exec(expression) ?? [];
		const entryName = dotted ?? bracketed;
		if (!entryName) return otherVariable.test(expression) ? false : undefined;
		// An entry reads the environment it inherits: a step's from its job's and the workflow's, and so on out.
		for (const [index, env] of scopes.entries()) {
			if (opaqueMapping(env)) return undefined;
			const key = keyOf(env, entryName);
			if (key === undefined) continue;
			// A step's own entry wins over GITHUB_ENV; an inherited one, whatever ran first can rewrite.
			if ((index > 0 || !ownScope) && !inheritedHolds) return undefined;
			return passes(env[key], scopes.slice(index + 1), keyOf, inheritedHolds, false);
		}
		return inheritedHolds ? false : undefined;
	};
	let verdict: boolean | undefined = false;
	const jobs = workflow?.jobs && typeof workflow.jobs === 'object' ? Object.values(workflow.jobs) : [];
	for (const job of jobs as any[]) {
		if (literallyFalse(job)) continue;
		// A called workflow's steps are in another file, and it reads `vars` itself, so it may run the action.
		if (typeof job?.uses === 'string') verdict = undefined;
		if (!Array.isArray(job?.steps)) continue;
		const ignoreCase = envNamesIgnoreCase(job);
		const readings = ignoreCase === undefined ? [exactKey, keyNamed] : [ignoreCase ? keyNamed : exactKey];
		// What a step inherits holds for the first step that runs, on a GitHub-hosted runner (no job-start hook), in a job
		// whose actions have no pre hook to run before it.
		const settled =
			ignoreCase !== undefined &&
			everyStep(job.steps).every((step: any) =>
				typeof step?.uses === 'string'
					? isPinnedDeployAction(step)
					: step !== null && typeof step === 'object' && !('uses' in step) && !mayHoldAction(step)
			);
		// A step in a group runs alongside the others, so only a top-level step can be the first to run.
		const firstToRun = job.steps.find((step: any) => !literallyFalse(step));
		const steps = everyStep(job.steps);
		const results = new Set(
			readings.map((keyOf) => {
				let reading: boolean | undefined = false;
				for (const step of steps) {
					if (mayHoldAction(step)) reading = undefined;
					if (!isDeployAction(step) || literallyFalse(step)) continue;
					const scopes = [step.env, job.env, workflow?.env];
					const found = opaqueMapping(step.with)
						? undefined
						: passes(actionInput(step, 'target'), scopes, keyOf, settled && step === firstToRun);
					if (found === true) return true;
					if (found === undefined) reading = undefined;
				}
				return reading;
			})
		);
		if (results.size === 1 && results.has(true)) return true;
		if (results.size > 1 || results.has(undefined)) verdict = undefined;
	}
	return verdict;
}

/** The target rules of the pinned HarperFast/deploy-action (`src/inputs.ts`), which are narrower than the CLI's. */
function deployActionTakes(target: string): boolean {
	try {
		const url = new URL(target);
		if (url.username || url.password) return false;
		return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOST.test(url.hostname));
	} catch {
		return false;
	}
}

/**
 * A description comes back only for an audience the action takes, so the variable checks it is passed to need to judge
 * only a kept value.
 */
export function deployActionUse(
	passes: boolean | undefined,
	audience: string,
	workflow: string,
	name: string,
	notes: string[],
	starter = false
): string | undefined {
	if (passes === undefined) {
		notes.push(
			`Not verified from ${workflow}: whether HarperFast/deploy-action's target there is ${name}. Setup reads only a ` +
				`target of \${{ vars.${name} }}, or an env entry holding it that nothing can rewrite or read in another case.`
		);
	}
	if (passes !== true) return undefined;
	if (!deployActionTakes(audience)) {
		throw cliError(
			`${starter ? `The starter ${workflow}` : workflow} runs HarperFast/deploy-action, which refuses an http:// target ` +
				`other than a loopback address, so it could never reach ${audience}. Run setup against the cluster's https:// ` +
				`URL, or ${starter ? 'write your own workflow' : `change ${workflow}`}. Nothing was changed.`
		);
	}
	return `${workflow} passes it to HarperFast/deploy-action`;
}

/** Sets a repository variable to the cluster's target unless it already names one; throws, after the cluster part, when it can't. */
export function setupGithubVariable(fullName: string, name: string, audience: string, deployAction?: string): void {
	const setCommand = `  gh variable set ${name} --repo ${fullName} --body ${audience}`;
	let current = readGithubVariable(fullName, name);
	let action = variableAction(current, audience);
	let variableWrite: { ok: boolean; reason?: string } | undefined;
	if (action === 'set') {
		variableWrite = createGithubVariable(fullName, name, audience);
		if (!variableWrite.ok) {
			// Someone may have created it since the read; judge what is there now rather than the failure.
			const now = readGithubVariable(fullName, name);
			if (now.state === 'set') {
				current = now;
				action = variableAction(now, audience);
			}
		}
	}
	if (action === 'keep' && deployAction && !deployActionTakes((current as { value: string }).value)) {
		throw cliError(
			`The cluster is set up. ${untakenTarget(name, fullName, (current as { value: string }).value, audience, deployAction)}`
		);
	}
	if (action === 'keep') {
		console.log(chalk.green(`✓ The ${name} variable on ${fullName} is already ${audience}.`));
		return;
	}
	if (action === 'conflict') {
		throw new VariableNamesAnotherCluster(
			`The cluster is set up, but the ${name} variable on ${fullName} is ` +
				`${withoutCredentials((current as { value: string }).value)}, so its workflows deploy there; setup left it as it is. ` +
				`To deploy to ${audience} instead, set it with:\n${setCommand}`
		);
	}
	const variable = variableWrite ?? { ok: false, reason: (current as { reason: string }).reason };
	if (!variable.ok) {
		throw cliError(
			`The cluster is set up, but the ${name} repository variable was not set (${variable.reason}). Set it with:\n` +
				setCommand
		);
	}
	console.log(chalk.green(`✓ Set the ${name} variable on ${fullName} to ${audience}.`));
}

export async function setupGithubActions(req: any, transport: any, component: string): Promise<void> {
	const interactive = Boolean(process.stdin.isTTY);
	const names = deriveCiNames(component);

	const { response: initial, audience } = await resolveSetupTarget(transport, { operation: 'list_oidc_trust' });
	const notes: string[] = [];
	const repository = await resolveGithubRepository(req, interactive, notes);
	const { fullName, repositoryId } = repository;
	const workflow = canonicalWorkflowPath(rawStringArg(req, 'workflow') ?? DEFAULT_WORKFLOW);
	const branch = rawStringArg(req, 'branch') ?? DEFAULT_BRANCH;
	const environment = rawStringArg(req, 'environment') ?? DEFAULT_ENVIRONMENT;

	if (repository.defaultBranch && repository.defaultBranch !== branch) {
		notes.push(`The repository's default branch is "${repository.defaultBranch}"; the policy pins "${branch}".`);
	}
	const checkout = readCheckoutWorkflow(repository, workflow, notes);
	if (checkout?.content !== undefined) {
		const check = checkWorkflowFile(checkout.content, branch, environment);
		if (check.problems.length > 0) {
			throw cliError(
				`${workflow} cannot match the trust policy: ${check.problems.join('; ')}. Pass branch= or environment= to ` +
					'match the workflow, or change the workflow.'
			);
		}
		for (const item of check.unverified) notes.push(`Not verified from ${workflow}: ${item}.`);
	} else if (checkout) {
		notes.push(`${workflow} is not in this checkout, so its branch and environment were not checked.`);
	}
	const deployAction = deployActionUse(
		checkout?.content !== undefined && passesTargetToDeployAction(checkout.content, TARGET_VARIABLE),
		audience,
		workflow,
		TARGET_VARIABLE,
		notes
	);

	const desired: DesiredRecords = {
		role: { role: names.role, permission: { super_user: false, operations: CI_DEPLOY_OPERATIONS } },
		user: { username: names.user, role: names.role },
		policy: {
			id: names.policy,
			issuer: GITHUB_ACTIONS_ISSUER,
			audience,
			user: names.user,
			claims: {
				repository_id: repositoryId,
				workflow_ref: buildWorkflowRef(fullName, workflow, branch),
				environment,
			},
			operations: CI_DEPLOY_OPERATIONS,
			description: `GitHub Actions deploys of ${component} from ${fullName} (${workflow} on ${branch})`,
		},
	};

	const roles: any = await cliOperations({ ...transport, operation: 'list_roles' }, true);
	const users: any = await cliOperations({ ...transport, operation: 'list_users' }, true);
	const plan = planReconcile(
		{ roles: asList(roles), users: asList(users), policies: asList(initial?.policies) },
		desired
	);
	if (plan.conflicts.length > 0) {
		throw cliError(`Nothing was changed.\n${plan.conflicts.map((conflict) => `  - ${conflict}`).join('\n')}`);
	}
	assertGithubVariableSettable(repository, TARGET_VARIABLE, audience, true, deployAction);

	const created: string[] = [];
	const policiesNow = async () =>
		asList(((await cliOperations({ ...transport, operation: 'list_oidc_trust' }, true)) as any)?.policies);
	const policyNow = async () => (await policiesNow()).find((policy: any) => policy?.id === names.policy);
	if (plan.role === 'create' || plan.user === 'create' || plan.policy === 'create') {
		console.log(chalk.gray('Creating what is missing. If this stops partway, run it again to finish.'));
	}
	if (plan.role === 'create') {
		await cliOperations({ ...transport, operation: 'add_role', ...desired.role }, true);
		created.push(`role ${names.role}`);
	}
	if (plan.user === 'create') {
		await cliOperations(
			{
				...transport,
				operation: 'add_user',
				username: names.user,
				role: names.role,
				active: true,
				// Nothing signs in with it: runs authenticate through the trust policy.
				password: randomBytes(32).toString('base64url'),
			},
			true
		);
		created.push(`user ${names.user}`);
	}
	if (plan.policy === 'create') {
		// add_oidc_trust replaces a policy, so one another super user creates (enabled or not) since the
		// preflight would be overwritten. Checking again narrows that window to one round trip. An existing
		// policy is never written, so this can't undo a disable or a drop.
		const policies = await policiesNow();
		if (policies.some((policy: any) => policy?.id === names.policy)) {
			throw cliError(`Trust policy "${names.policy}" was created while setup ran. Run setup again to check it.`);
		}
		const rival = rivalPolicyProblem(policies, desired.policy);
		if (rival) throw cliError(`${rival} Run setup again to check it.`);
		const response: any = await cliOperations({ ...transport, operation: 'add_oidc_trust', ...desired.policy }, true);
		if (response?.warning) console.log(chalk.yellow(response.warning));
		created.push(`trust policy ${names.policy}`);
	}

	const stored: any = await policyNow();
	const verifyProblems = stored ? policyDifferences(stored, desired.policy) : ['it is missing'];
	if (stored?.invalid_reason) verifyProblems.push(stored.invalid_reason);
	if (verifyProblems.length > 0) {
		throw cliError(`Trust policy "${names.policy}" did not verify: ${verifyProblems.join('; ')}.`);
	}

	console.log(chalk.green(`\n✓ The cluster is set up for GitHub Actions deploys of ${component} from ${fullName}.`));
	console.log(
		chalk.gray(
			`  ${created.length > 0 ? `Created ${created.join(', ')}.` : 'Everything already matched; nothing was changed.'}\n` +
				`  Runs of ${workflow} on ${branch}, in the ${environment} environment, act as ${names.user}, which can ` +
				`run ${CI_DEPLOY_OPERATIONS.slice(0, -1).join(', ')} and ${CI_DEPLOY_OPERATIONS.at(-1)} — for any component on this cluster, not only ${component}.`
		)
	);
	for (const note of notes) console.log(chalk.yellow(`  ${note}`));
	console.log(
		chalk.gray(
			`  To revoke: harper drop_oidc_trust id=${names.policy} stops new runs; ` +
				`harper alter_user username=${names.user} active=false also stops a token already issued (it lasts an hour).`
		)
	);

	setupGithubVariable(fullName, TARGET_VARIABLE, audience, deployAction);
	console.log(chalk.green(`✓ ${fullName} can deploy ${component} to ${audience} from GitHub Actions.`));
}
