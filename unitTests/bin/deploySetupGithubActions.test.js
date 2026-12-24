'use strict';

// `harper deploy setup=true provider=github-actions` writes a trust policy that must match, claim for
// claim, the token a GitHub Actions run presents; a mismatch only ever shows up as a bare 401 in CI.
// These cases cover the derivations and the create-missing-only reconcile. The end-to-end run against
// a real Harper is integrationTests/security/deploy-setup-github-actions.test.ts.
const assert = require('node:assert');
const YAML = require('yaml');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const cliOperationsModule = require('#js/bin/cliOperations');
const {
	buildWorkflowRef,
	canonicalWorkflowPath,
	checkPreviewWorkflowFile,
	checkWorkflowFile,
	deriveCiNames,
	planReconcile,
	policyDifferences,
	rawStringArg,
	roleDifference,
	userDifference,
	CI_DEPLOY_OPERATIONS,
	variableAction,
	withoutCredentials,
	passesTargetToDeployAction,
	GITHUB_ACTIONS_ISSUER,
	setupGithubActions,
} = require('#src/bin/deploySetupGithubActions');
const { buildRequest } = require('#src/bin/cliOperations');
const { starterPreviewWorkflow } = require('#src/bin/previewSetup');

const desired = () => ({
	role: { role: 'web-ci-deploy', permission: { super_user: false, operations: [...CI_DEPLOY_OPERATIONS] } },
	user: { username: 'web-ci-deploy', role: 'web-ci-deploy' },
	policy: {
		id: 'github-actions-web',
		issuer: GITHUB_ACTIONS_ISSUER,
		audience: 'https://cluster.example.com:9925/',
		user: 'web-ci-deploy',
		claims: {
			repository_id: '67890',
			workflow_ref: 'acme/web/.github/workflows/deploy.yaml@refs/heads/main',
			environment: 'production',
		},
		operations: [...CI_DEPLOY_OPERATIONS],
		description: 'GitHub Actions deploys of web',
	},
});

const matchingRole = () => ({ id: 'web-ci-deploy', role: 'web-ci-deploy', permission: desired().role.permission });
const matchingUser = () => ({ username: 'web-ci-deploy', active: true, role: { role: 'web-ci-deploy' } });
const matchingPolicy = () => ({ ...desired().policy, enabled: true });

describe('deploySetupGithubActions', () => {
	describe('deriveCiNames', () => {
		it('names the role, user and policy after the component, so projects can share a cluster', () => {
			assert.deepStrictEqual(deriveCiNames('web'), {
				role: 'web-ci-deploy',
				user: 'web-ci-deploy',
				policy: 'github-actions-web',
			});
		});

		it('refuses a policy id add_oidc_trust would reject, before anything is written', () => {
			assert.throws(() => deriveCiNames('x'.repeat(120)), /not a valid trust policy id/);
		});
	});

	describe('buildWorkflowRef', () => {
		it("matches GitHub's workflow_ref claim: owner/repo/path@refs/heads/branch", () => {
			assert.strictEqual(
				buildWorkflowRef('acme/web', '.github/workflows/deploy.yaml', 'main'),
				'acme/web/.github/workflows/deploy.yaml@refs/heads/main'
			);
		});
	});

	describe('canonicalWorkflowPath', () => {
		// The file check and the claim must name the same path, spelled as GitHub spells it.
		it('normalizes the spellings that name the same file', () => {
			for (const spelling of [
				'.github/workflows/deploy.yaml',
				'./.github/workflows/deploy.yaml',
				'.github/workflows/./deploy.yaml',
				'.github/workflows/../workflows/deploy.yaml',
			]) {
				assert.strictEqual(canonicalWorkflowPath(spelling), '.github/workflows/deploy.yaml');
			}
		});

		it('refuses a path GitHub would never run a workflow from', () => {
			for (const path of [
				'/Users/me/app/.github/workflows/deploy.yaml',
				'deploy.yaml',
				'.github/workflows/ci/deploy.yaml',
				'.github/workflows/deploy.yaml.bak',
			]) {
				assert.throws(() => canonicalWorkflowPath(path), /must name a \.yml or \.yaml file in \.github\/workflows\//);
			}
		});
	});

	describe('rawStringArg', () => {
		let savedArgv;
		beforeEach(() => {
			savedArgv = process.argv;
		});
		afterEach(() => {
			process.argv = savedArgv;
		});

		// buildRequest JSON-parses every value, so a branch named "1.0" would otherwise pin "1".
		it('keeps a numeric-looking branch as typed', () => {
			process.argv = ['node', 'harper', 'deploy', 'setup=true', 'branch=1.0', 'repository_id=00123'];
			const req = buildRequest();
			assert.strictEqual(req.branch, 1);
			assert.strictEqual(rawStringArg(req, 'branch'), '1.0');
			assert.strictEqual(rawStringArg(req, 'repository_id'), '00123');
		});

		it('keeps the raw values out of the request body and any serialization', () => {
			process.argv = ['node', 'harper', 'deploy', 'auth_password=s3cret', 'branch=main'];
			const req = buildRequest();
			assert.ok(!Object.keys(req).includes('_rawArgs'));
			// Only the parsed fields, so the raw copy adds no second place a credential can leak from.
			assert.deepStrictEqual(JSON.parse(JSON.stringify(req)), {
				operation: 'deploy_component',
				auth_password: 's3cret',
				branch: 'main',
			});
		});

		it('falls back to the parsed value for a hand-built request', () => {
			assert.strictEqual(rawStringArg({ branch: 'main' }, 'branch'), 'main');
			assert.strictEqual(rawStringArg({}, 'branch'), undefined);
		});
	});

	describe('checkWorkflowFile', () => {
		const workflow = (branches, environment) => `
on:
  push:
    branches: ${JSON.stringify(branches)}
jobs:
  test:
    runs-on: ubuntu-latest
  deploy:
    runs-on: ubuntu-latest
    environment: ${JSON.stringify(environment)}
    permissions:
      id-token: write
`;
		const ID_TOKEN = '    permissions:\n      id-token: write\n';

		it('accepts a workflow that deploys from the branch, in the environment', () => {
			assert.deepStrictEqual(checkWorkflowFile(workflow(['main'], 'production'), 'main', 'production'), {
				problems: [],
				unverified: [],
			});
		});

		it('refuses a branch the workflow never deploys from', () => {
			const { problems } = checkWorkflowFile(workflow(['release'], 'production'), 'main', 'production');
			assert.match(problems[0], /pushes to release, not "main"/);
		});

		// GitHub matches on.push.branches as globs; setup must not refuse a pattern it can't evaluate.
		it('reports a branch pattern as unverified rather than a mismatch', () => {
			const { problems, unverified } = checkWorkflowFile(workflow(['**'], 'production'), 'main', 'production');
			assert.deepStrictEqual(problems, []);
			assert.match(unverified[0], /that \*\* matches "main"/);
		});

		it("treats GitHub's + quantifier as a pattern", () => {
			const { problems, unverified } = checkWorkflowFile(workflow(['mai+n'], 'production'), 'main', 'production');
			assert.deepStrictEqual(problems, []);
			assert.strictEqual(unverified.length, 1);
		});

		// A manual run can still deploy from the branch the push filter leaves out.
		it('reports a branch only workflow_dispatch can reach as unverified', () => {
			const content =
				'on:\n  push:\n    branches: [release]\n  workflow_dispatch:\njobs:\n  deploy:\n    environment: production\n' +
				ID_TOKEN;
			const { problems, unverified } = checkWorkflowFile(content, 'main', 'production');
			assert.deepStrictEqual(problems, []);
			assert.match(unverified[0], /only workflow_dispatch can run it there/);
		});

		it('reports a branch a scheduled or dispatched run can reach as unverified', () => {
			const content =
				'on:\n  push:\n    branches: [release]\n  schedule:\n    - cron: "0 0 * * *"\njobs:\n  deploy:\n    environment: production\n' +
				ID_TOKEN;
			const { problems, unverified } = checkWorkflowFile(content, 'main', 'production');
			assert.deepStrictEqual(problems, []);
			assert.match(unverified[0], /only schedule can run it there/);
		});

		// GitHub leaves the environment claim out of a token for a job with none.
		it('refuses a workflow in which no job sets an environment', () => {
			const content = 'on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n';
			assert.match(checkWorkflowFile(content, 'main', 'production').problems[0], /no job sets an environment/);
		});

		it('cannot tell the environment of a job that calls a reusable workflow', () => {
			const content =
				'on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    uses: ./.github/workflows/release.yaml\n';
			const { problems, unverified } = checkWorkflowFile(content, 'main', 'production');
			assert.deepStrictEqual(problems, []);
			assert.match(unverified[0], /"production" environment/);
		});

		// YAML reads an unquoted 1.0 as a number; GitHub matches it as the branch name it spells.
		it('compares branch entries as text', () => {
			const content = 'on:\n  push:\n    branches: [1.0]\njobs:\n  deploy:\n    environment: production\n' + ID_TOKEN;
			assert.deepStrictEqual(checkWorkflowFile(content, '1.0', 'production').problems, []);
		});

		it('refuses an environment no job runs in', () => {
			const { problems } = checkWorkflowFile(workflow(['main'], 'staging'), 'main', 'production');
			assert.match(problems[0], /environment staging, not "production"/);
		});

		it('reads an environment given as { name }', () => {
			const content =
				'on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    environment:\n      name: production\n' + ID_TOKEN;
			assert.deepStrictEqual(checkWorkflowFile(content, 'main', 'production').problems, []);
		});

		// An expression is resolved at run time, so it can't be checked here; it must not read as a match.
		it('reports expressions and missing filters as unverified, not as a match', () => {
			const content = 'on: [push]\njobs:\n  deploy:\n    environment: ${{ inputs.env }}\n';
			const { problems, unverified } = checkWorkflowFile(content, 'main', 'production');
			assert.deepStrictEqual(problems, []);
			assert.strictEqual(unverified.length, 2);
		});

		// Without `id-token: write` the CLI can't request a token, so the policy is never used.
		it('refuses when no job in the environment may request an identity token', () => {
			const content = 'on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    environment: production\n';
			assert.match(checkWorkflowFile(content, 'main', 'production').problems[0], /permissions: id-token: write/);
		});

		it("takes the workflow's permissions for a job with none of its own", () => {
			const content =
				'on:\n  push:\n    branches: [main]\npermissions:\n  id-token: write\njobs:\n  deploy:\n    environment: production\n';
			assert.deepStrictEqual(checkWorkflowFile(content, 'main', 'production').problems, []);
		});

		it("lets a job's own permissions replace the workflow's", () => {
			const content =
				'on:\n  push:\n    branches: [main]\npermissions:\n  id-token: write\njobs:\n  deploy:\n    environment: production\n    permissions:\n      contents: read\n';
			assert.match(checkWorkflowFile(content, 'main', 'production').problems[0], /id-token: write/);
		});

		// The deploy may be a reusable workflow that sets the environment and the permission itself.
		it('reports the token permission as unverified when a job calls a reusable workflow', () => {
			const content =
				'on:\n  push:\n    branches: [main]\njobs:\n  gate:\n    environment: production\n  deploy:\n    needs: gate\n    uses: ./.github/workflows/release.yaml\n';
			const { problems, unverified } = checkWorkflowFile(content, 'main', 'production');
			assert.deepStrictEqual(problems, []);
			assert.match(unverified[0], /id-token: write/);
		});

		it('accepts write-all', () => {
			const content =
				'on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    environment: production\n    permissions: write-all\n';
			assert.deepStrictEqual(checkWorkflowFile(content, 'main', 'production').problems, []);
		});

		it('reports a file it cannot parse', () => {
			assert.match(checkWorkflowFile('on: [', 'main', 'production').problems[0], /not valid YAML/);
		});
	});

	describe('checkPreviewWorkflowFile', () => {
		const starter = starterPreviewWorkflow({ app: 'shop', branch: 'main' });
		const check = (content, branch = 'main') => checkPreviewWorkflowFile(content, branch, 'preview', 'preview-cleanup');
		const sameRepository = ' && github.event.pull_request.head.repo.full_name == github.repository';
		const deployIf = `    if: vars.HARPER_PREVIEW_TARGET != '' && github.event.action != 'closed'${sameRepository}\n`;
		const withHeadEnv = starter
			.replace('permissions: {}\n', 'permissions: {}\nenv:\n  PR: ${{ github.event.pull_request.number }}\n')
			.replace(
				'    concurrency:\n',
				'    env:\n      BRANCH: ${{ github.event.pull_request.head.ref }}\n      SHA: ${{ github.event.pull_request.head.sha }}\n    concurrency:\n'
			);
		const withDeployStep = (step) =>
			withHeadEnv.replace('      - name: Deploy the preview\n', `${step}      - name: Deploy the preview\n`);
		const problemsOf = (content, branch) => check(content, branch).problems.join('\n');

		it('accepts the starter workflow setup writes', () => {
			assert.deepStrictEqual(check(starter), { problems: [], unverified: [], unsafe: [] });
		});

		it('refuses a workflow with no pull_request_target trigger', () => {
			assert.match(
				problemsOf(starter.replace('pull_request_target:', 'pull_request:')),
				/no pull_request_target trigger/
			);
			assert.match(problemsOf('on: push\njobs: {}\n'), /no pull_request_target trigger/);
		});

		it('refuses a branch filter that leaves out the default branch, and cannot read a pattern', () => {
			assert.match(problemsOf(starter, 'trunk'), /pull requests into main, not "trunk"/);
			assert.deepStrictEqual(check(starter.replace('branches: ["main"]', "branches: ['release/**']")).unverified, [
				'that release/** matches "main"',
			]);
		});

		it('refuses a job in the environment that would run for fork pull requests', () => {
			assert.match(
				problemsOf(starter.replace(deployIf, "    if: github.event.action != 'closed'\n")),
				/job "deploy" runs for pull requests from forks/
			);
			assert.match(problemsOf(starter.replace(deployIf, '')), /job "deploy" runs for pull requests from forks/);
		});

		it('takes neither head.repo.fork nor a test inside an || as excluding forks', () => {
			const forkFalse = starter.replace(deployIf, '    if: ${{ !github.event.pull_request.head.repo.fork }}\n');
			assert.deepStrictEqual(check(forkFalse).unsafe, ['that job "deploy" excludes fork pull requests']);
			const either = starter.replace(
				deployIf,
				`    if: github.event.action == 'opened' ||${sameRepository.slice(3)}\n`
			);
			assert.deepStrictEqual(check(either).unsafe, ['that job "deploy" excludes fork pull requests']);
			const needs = starter.replace(deployIf, '    needs: [gate]\n');
			assert.deepStrictEqual(check(needs).unsafe, ['that job "deploy" excludes fork pull requests']);
		});

		it('follows needs into a job that excludes forks, unless the job runs past it being skipped', () => {
			const gate = `  gate:\n${deployIf}    runs-on: ubuntu-latest\n`;
			const gated = starter.replace(deployIf, '    needs: [gate]\n').replace('jobs:\n', `jobs:\n${gate}`);
			assert.deepStrictEqual(check(gated), { problems: [], unverified: [], unsafe: [] });
			const always = gated.replace('    needs: [gate]\n', '    needs: [gate]\n    if: always()\n');
			assert.deepStrictEqual(check(always).unsafe, ['that job "deploy" excludes fork pull requests']);
			const labeled = gated.replace(
				'    needs: [gate]\n',
				"    needs: [gate]\n    if: success() || github.event.action == 'labeled'\n"
			);
			assert.deepStrictEqual(check(labeled).unsafe, ['that job "deploy" excludes fork pull requests']);
			const capitalized = gated.replace('    needs: [gate]\n', '    needs: [gate]\n    if: Always()\n');
			assert.deepStrictEqual(check(capitalized).unsafe, ['that job "deploy" excludes fork pull requests']);
		});

		it('cannot read a condition that names the head repository without plainly admitting only it', () => {
			for (const condition of [
				'${{ !(github.event.pull_request.head.repo.full_name == github.repository) }}',
				'(github.event.pull_request.head.repo.full_name == github.repository) == false',
				'${{ !!github.event.pull_request.head.repo.fork }}',
			]) {
				const negated = starter.replace(deployIf, `    if: ${condition}\n`);
				assert.deepStrictEqual(check(negated), {
					problems: [],
					unverified: [],
					unsafe: ['that job "deploy" excludes fork pull requests'],
				});
			}
		});

		it('checks every job that holds the identity token, whatever its environment', () => {
			const expression = starter.replace('    environment: preview-cleanup\n', '    environment: ${{ inputs.env }}\n');
			const unguarded = expression.replace(
				"    if: vars.HARPER_PREVIEW_TARGET != '' && github.event.action == 'closed' && github.event.pull_request.head.repo.full_name == github.repository\n",
				''
			);
			assert.match(problemsOf(unguarded), /job "cleanup" runs for pull requests from forks/);
		});

		it('reads a same-repository condition in any case, and with properties in brackets', () => {
			const clean = { problems: [], unverified: [], unsafe: [] };
			const bracketed = "github['event']['pull_request']['head']['repo']['full_name'] == github['repository']";
			for (const condition of [
				bracketed,
				'GitHub.Event.Pull_Request.Head.Repo.Full_Name == GITHUB.REPOSITORY',
				"github.event.pull_request.base.repo.full_name == github.event[ 'pull_request' ].head.repo.full_name",
			]) {
				const deployIfWith = `    if: \${{ github.event.action != 'closed' && ${condition} }}\n`;
				assert.deepStrictEqual(check(starter.replace(deployIf, deployIfWith)), clean, condition);
			}
			const gate = `  gate:\n    if: \${{ ${bracketed} }}\n    runs-on: ubuntu-latest\n`;
			const gated = starter.replace(deployIf, '    needs: [gate]\n').replace('jobs:\n', `jobs:\n${gate}`);
			assert.deepStrictEqual(check(gated), clean);
			const always = gated.replace('    needs: [gate]\n', '    needs: [gate]\n    if: always()\n');
			assert.deepStrictEqual(check(always).unsafe, ['that job "deploy" excludes fork pull requests']);
			const either = starter.replace(deployIf, `    if: \${{ github.event.action == 'labeled' || ${bracketed} }}\n`);
			assert.match(problemsOf(either), /job "deploy" runs for pull requests from forks/);
			const quoted = starter.replace(
				deployIf,
				"    if: ${{ 'github.event.pull_request.head.repo.full_name == github.repository' }}\n"
			);
			assert.deepStrictEqual(check(quoted).unsafe, ['that job "deploy" excludes fork pull requests']);
		});

		it('groups by parentheses outside quoted text only', () => {
			const clean = { problems: [], unverified: [], unsafe: [] };
			const sameRepository = 'github.event.pull_request.head.repo.full_name == github.repository';
			// `'''('` is the text `'(`: a quote inside a literal is written twice.
			for (const literal of ["'('", "')'", "'''('"]) {
				const condition = `(github.event.label.name != ${literal}) && (${sameRepository})`;
				for (const grouped of [condition, `(${condition})`]) {
					assert.deepStrictEqual(check(starter.replace(deployIf, `    if: \${{ ${grouped} }}\n`)), clean, grouped);
				}
			}
			const unbalanced = starter.replace(deployIf, `    if: \${{ ((${sameRepository}) }}\n`);
			assert.deepStrictEqual(check(unbalanced).unsafe, ['that job "deploy" excludes fork pull requests']);
		});

		it('refuses a workflow in which no job in the environment may request an identity token', () => {
			const noToken = starter.replace(
				'      id-token: write\n      pull-requests: write\n      deployments: write\n    concurrency:',
				'      pull-requests: write\n      deployments: write\n    concurrency:'
			);
			assert.match(problemsOf(noToken), /no job in the "preview" environment has `permissions: id-token: write`/);
			const cleanupNoToken = starter.replace(
				'      id-token: write\n      pull-requests: write\n      deployments: write\n    steps:\n      - name: Remove',
				'      pull-requests: write\n      deployments: write\n    steps:\n      - name: Remove'
			);
			assert.match(problemsOf(cleanupNoToken), /job "cleanup" runs in "preview-cleanup" without/);
		});

		it("refuses a job holding the identity token that checks out the pull request's head", () => {
			for (const ref of ['${{ github.event.pull_request.head.sha }}', '${{ github.head_ref }}', 'refs/pull/7/merge']) {
				const checkout = withDeployStep(`      - uses: actions/checkout@v5\n        with:\n          ref: ${ref}\n`);
				assert.match(
					problemsOf(checkout),
					/job "deploy" holds an identity token and checks out the pull request's head/,
					ref
				);
			}
			const fork = withDeployStep(
				'      - uses: actions/checkout@v5\n        with:\n          repository: ${{ github.event.pull_request.head.repo.full_name }}\n'
			);
			assert.match(problemsOf(fork), /checks out the pull request's head \(repository/);
			const grouped = withDeployStep(
				'      - parallel:\n          - parallel:\n              - uses: actions/checkout@v5\n                with:\n' +
					'                  ref: ${{ github.event.pull_request.head.sha }}\n          - run: gh pr checkout "$PR"\n'
			);
			assert.match(problemsOf(grouped), /checks out the pull request's head \(ref: /);
			assert.match(problemsOf(grouped), /a step checks out the pull request's head/);
			// A sibling's GITHUB_ENV write shows only after the group, so it cannot change the job's SHA for the checkout.
			const sibling = '          - run: echo "SHA=main" >> "$GITHUB_ENV"\n';
			const groupCheckout =
				'          - uses: actions/checkout@v5\n            with:\n              ref: ${{ env.SHA }}\n';
			for (const group of [`${sibling}${groupCheckout}`, `${groupCheckout}${sibling}`]) {
				assert.match(
					problemsOf(withDeployStep(`      - parallel:\n${group}`)),
					/checks out the pull request's head \(ref: /
				);
			}
			const earlierWrite = withDeployStep(
				`      - run: echo "SHA=main" >> "$GITHUB_ENV"\n      - parallel:\n${groupCheckout}`
			);
			assert.doesNotMatch(problemsOf(earlierWrite), /\(ref: /);
			assert.match(check(earlierWrite).unsafe.join('\n'), /checkout ref \(\$\{\{ env\.SHA \}\}\)/);
			for (const run of ['gh pr checkout "$PR"', 'git fetch origin pull/$PR/head && git checkout FETCH_HEAD']) {
				assert.match(
					problemsOf(withDeployStep(`      - run: ${run}\n`)),
					/a step checks out the pull request's head/,
					run
				);
			}
		});

		it("reads actions/checkout's ref and repository in any case, as the runner passes them on", () => {
			const head = withDeployStep(
				'      - uses: actions/checkout@v5\n        with:\n          Ref: ${{ github.event.pull_request.head.sha }}\n'
			);
			assert.match(problemsOf(head), /checks out the pull request's head \(ref: /);
			const fork = withDeployStep(
				'      - uses: actions/checkout@v5\n        with:\n          REPOSITORY: ${{ github.event.pull_request.head.repo.full_name }}\n'
			);
			assert.match(problemsOf(fork), /checks out the pull request's head \(repository: /);
		});

		it("refuses a git command whose variable holds the pull request's head, wherever env sets it", () => {
			const stepEnv = '        env:\n          REF: ${{ github.event.pull_request.head.sha }}\n';
			for (const step of [
				'      - run: git fetch origin "$SHA" && git checkout "$SHA"\n',
				'      - run: git checkout ${{ env.SHA }}\n',
				'      - run: |\n          git checkout \\\n            "${SHA}"\n',
				`      - run: git switch --detach "$REF"\n${stepEnv}`,
				'      - run: git fetch origin "$GITHUB_HEAD_REF"\n',
				'      - run: git checkout ${{ inputs.sha || env.SHA }}\n',
				'      - run: git fetch origin "$REF"\n        env:\n          REF: pull/42/head\n',
				'      - run: git fetch origin ${{ github.event.pull_request.merge_commit_sha }}\n',
				"      - run: git fetch origin ${{ format('refs/pull/{0}/head', github.event.number) }} && git checkout FETCH_HEAD\n",
				'      - run: git -C $(cd .; pwd) fetch origin "${{ github.event.pull_request.head.sha }}"\n',
				'      - run: git -C $(cd .; pwd) fetch origin "$SHA"\n',
				'      - run: git -C `cd .; pwd` fetch origin "$SHA"\n',
				'      - run: git fetch 2>&1 origin "$SHA"\n',
				'      - run: git fetch origin "a;b" "$SHA"\n',
				'      - run: git fetch origin "a\\";b" "$SHA"\n',
				'      - run: git fetch origin a\\;b "$SHA"\n',
				'      - run: git fetch <&- origin "$SHA"\n',
				'      - run: FOO="\\"bar" git fetch origin "${{ github.event.pull_request.head.sha }}"\n',
				'      - uses: actions/checkout@v5\n        with:\n          ref: ${{ env.SHA }}\n',
				'      - run: |\n          SHA=main\n          git checkout ${{ env.SHA }}\n',
				'      - run: git checkout ${{ env.SHA }}\n      - run: echo "SHA=main" >> "$GITHUB_ENV"\n',
			]) {
				assert.match(problemsOf(withDeployStep(step)), /checks out the pull request's head/, step);
			}
			const workflowEnv = withDeployStep('      - run: git checkout "$HEAD"\n').replace(
				'env:\n',
				'env:\n  HEAD: ${{ github.event.pull_request.head.ref }}\n'
			);
			assert.match(problemsOf(workflowEnv), /a step checks out the pull request's head/);
		});

		it('cannot verify a git command that carries anything but literal text, and accepts a literal one', () => {
			const unverified = (command) => `that \`${command}\` in job "deploy" does not check out the pull request's head`;
			for (const command of [
				'git checkout "$TARGET"',
				'git checkout "$(gh pr view "$PR" --json headRefOid -q .headRefOid)"',
				'git checkout `cat .pr-sha`',
				'git fetch origin "$GITHUB_SHA"',
				'git fetch origin "$BRANCH_NAME"',
				'git checkout main && ./deploy.sh "$APP_DIR"',
				'git checkout ${{ github.event.pull_request.base.sha }}',
				'git fetch origin ${{ github.base_ref }}',
				'git clone "https://x:${{ secrets.TOOLS_TOKEN }}@github.com/acme/tools" "$RUNNER_TEMP/tools"',
			]) {
				const step = withDeployStep(`      - run: ${command}\n        env:\n          BRANCH_NAME: main\n`);
				assert.deepStrictEqual(check(step), { problems: [], unverified: [], unsafe: [unverified(command)] }, command);
			}
			for (const command of ['git checkout main', 'git fetch origin main && git checkout FETCH_HEAD']) {
				const literal = withDeployStep(`      - run: ${command}\n`);
				assert.deepStrictEqual(check(literal), { problems: [], unverified: [], unsafe: [] }, command);
			}
			const alias = withDeployStep('      - run: git checkout "$REF"\n        env:\n          REF: ${{ env.SHA }}\n');
			assert.deepStrictEqual(check(alias), {
				problems: [],
				unverified: [],
				unsafe: [unverified('git checkout "$REF"')],
			});
			for (const [script, gitLine] of [
				['cat .pr-sha |\n            xargs git checkout', 'xargs git checkout'],
				['git fetch --stdin origin < .pr-refs', 'git fetch --stdin origin < .pr-refs'],
				['git checkout "\n          $SHA"', 'git checkout "'],
				['git -C "$(\n            pwd\n          )" fetch origin "$SHA"', 'git -C "$('],
				['git checkout main\n          ./deploy.sh "$APP_DIR"', 'git checkout main'],
			]) {
				const elsewhere = withDeployStep(`      - run: |\n          ${script}\n`);
				assert.deepStrictEqual(
					check(elsewhere),
					{ problems: [], unverified: [], unsafe: [unverified(gitLine)] },
					script
				);
			}
			const fromGithubEnv = withDeployStep(
				'      - run: echo "BRANCH_NAME=$(cat .pr-branch)" >> "$GITHUB_ENV"\n      - run: git checkout ${{ env.BRANCH_NAME }}\n        env:\n          BRANCH_NAME: main\n'
			);
			assert.deepStrictEqual(check(fromGithubEnv).unsafe, [
				'that `git checkout ${{ env.BRANCH_NAME }}` in job "deploy" does not check out the pull request\'s head',
			]);
			const mentioned = withDeployStep(
				'      - run: |\n          echo "Deploying BRANCH_NAME=${{ github.base_ref }} at ${{ github.event.pull_request.head.sha }}"\n          git checkout "$BRANCH_NAME"\n        env:\n          BRANCH_NAME: main\n'
			);
			assert.deepStrictEqual(check(mentioned).problems, [], 'what else the line says is not the value');
			for (const script of [
				'for TARGET in main; do git checkout "$TARGET"; done',
				'printf -v TARGET %s "$(cat .pr-sha)" && git checkout "$TARGET"',
			]) {
				const set = withDeployStep(`      - run: ${script}\n        env:\n          TARGET: main\n`);
				assert.strictEqual(check(set).unsafe.length, 1, script);
			}
			const overwritten = withDeployStep(
				'      - run: |\n          BRANCH_NAME=$(cat .pr-branch)\n          git checkout "$BRANCH_NAME"\n        env:\n          BRANCH_NAME: main\n'
			);
			assert.deepStrictEqual(check(overwritten).unsafe, [
				'that `git checkout "$BRANCH_NAME"` in job "deploy" does not check out the pull request\'s head',
			]);
		});

		it("leaves a variable a script assigns unverified, whatever step or order assigns the pull request's head", () => {
			const head = '${{ github.event.pull_request.head.sha }}';
			const unverified = (command) => [
				`that \`${command}\` in job "deploy" does not check out the pull request's head`,
			];
			for (const [steps, command] of [
				[
					`      - run: git checkout "$REF"\n        env:\n          REF: main\n      - run: REF=${head}; echo "$REF"\n`,
					'git checkout "$REF"',
				],
				[
					`      - run: |\n          REF=${head}\n          REF=main\n          git checkout "$REF"\n`,
					'git checkout "$REF"',
				],
				[
					`      - run: REF=${head}; REF=main; git checkout "$REF"\n`,
					'REF=' + head + '; REF=main; git checkout "$REF"',
				],
				[`      - run: |\n          REF=${head}\n          git checkout "$REF"\n`, 'git checkout "$REF"'],
				[
					`      - run: |\n          REF=main\n          git checkout "$REF"\n        env:\n          REF: ${head}\n`,
					'git checkout "$REF"',
				],
				[`      - run: |\n          read -r SHA < .base-sha\n          git checkout "$SHA"\n`, 'git checkout "$SHA"'],
				[`      - run: echo "SHA=main" >> "$GITHUB_ENV"\n      - run: git checkout "$SHA"\n`, 'git checkout "$SHA"'],
			]) {
				assert.deepStrictEqual(
					check(withDeployStep(steps)),
					{ problems: [], unverified: [], unsafe: unverified(command) },
					steps
				);
			}
		});

		it("notes a workflow that leaves a closed pull request's preview until it expires", () => {
			const noCleanup = starter.slice(0, starter.indexOf('  cleanup:\n'));
			assert.deepStrictEqual(check(noCleanup), {
				problems: [],
				unverified: [
					`that a closed pull request's preview is dropped before it expires, since no job here runs in "preview-cleanup"`,
				],
				unsafe: [],
			});
			const notOnClose = starter.replace(
				'types: [opened, reopened, synchronize, closed]',
				'types: [opened, reopened, synchronize]'
			);
			assert.deepStrictEqual(check(notOnClose).unverified, [
				"that a closed pull request's preview is dropped before it expires, since its pull_request_target types leave out closed",
			]);
		});

		it('notes a cleanup job that cannot run when a pull request closes, or whose condition it cannot read', () => {
			const cleanupIf =
				"    if: vars.HARPER_PREVIEW_TARGET != '' && github.event.action == 'closed' && github.event.pull_request.head.repo.full_name == github.repository\n";
			const excluded = starter.replace(cleanupIf, deployIf);
			assert.deepStrictEqual(check(excluded), {
				problems: [],
				unverified: [
					`that a closed pull request's preview is dropped before it expires, since job "cleanup" does not run when a pull request closes`,
				],
				unsafe: [],
			});
			const afterDeploy = starter.replace(cleanupIf, `${cleanupIf}    needs: [deploy]\n`);
			assert.deepStrictEqual(check(afterDeploy).unverified, check(excluded).unverified);
			const unknown = `that job "cleanup" runs when a pull request closes, which is what drops its preview before it expires`;
			for (const condition of [
				"github.event.action == 'closed' && github.event.pull_request.merged",
				"always() && github.event.action == 'closed'",
				"github.event.action == 'closed' || github.event.action == 'labeled'",
			]) {
				const unread = starter.replace(cleanupIf, `    if: ${condition}${sameRepository}\n`);
				assert.deepStrictEqual(check(unread).unverified, [unknown], condition);
			}
			const gate = `  gate:\n${cleanupIf}    runs-on: ubuntu-latest\n`;
			const gated = starter.replace(cleanupIf, '    needs: [gate]\n').replace('jobs:\n', `jobs:\n${gate}`);
			assert.deepStrictEqual(check(gated), { problems: [], unverified: [], unsafe: [] });
			const looped = gated.replace(`  gate:\n${cleanupIf}`, `  gate:\n${cleanupIf}    needs: [cleanup]\n`);
			assert.deepStrictEqual(check(looped).unverified, [unknown]);
		});

		it('reads a test that the variable setup sets is set as true, and no other variable', () => {
			const clean = { problems: [], unverified: [], unsafe: [] };
			assert.strictEqual(starter.match(/^ {4}if: vars\.HARPER_PREVIEW_TARGET != '' && /gm).length, 2);
			assert.deepStrictEqual(check(starter), clean);
			const ungated = starter.replace(/^ {4}if: vars\.HARPER_PREVIEW_TARGET != '' && /gm, '    if: ');
			// In `${{ }}`, so YAML reads a leading quote or `!` as part of the condition.
			const gatedWith = (gate, content = ungated) =>
				content.replace(/^ {4}if: (.*)$/gm, (_, condition) => `    if: \${{ ${gate} && ${condition} }}`);
			for (const gate of [
				"vars.HARPER_PREVIEW_TARGET != ''",
				"'' != vars.HARPER_PREVIEW_TARGET",
				'vars.HARPER_PREVIEW_TARGET',
				"(vars.HARPER_PREVIEW_TARGET != '')",
				"vars['HARPER_PREVIEW_TARGET'] != ''",
				"'' != Vars[ 'harper_preview_target' ]",
				'VARS.Harper_Preview_Target',
			]) {
				assert.deepStrictEqual(check(gatedWith(gate)), clean, gate);
			}
			const unknown = `that job "cleanup" runs when a pull request closes, which is what drops its preview before it expires`;
			for (const gate of [
				"vars.HARPER_CLI_TARGET != ''",
				"vars.HARPER_PREVIEW_TARGET_NEXT != ''",
				"vars['HARPER_PREVIEW_TARGET_NEXT'] != ''",
				"env.HARPER_PREVIEW_TARGET != ''",
				"vars.HARPER_PREVIEW_TARGET == ''",
				"vars.HARPER_PREVIEW_TARGET != 'https://cluster.example.com:9925/'",
				'!vars.HARPER_PREVIEW_TARGET',
			]) {
				assert.deepStrictEqual(check(gatedWith(gate)), { ...clean, unverified: [unknown] }, gate);
			}
			const cleanupIf = `    if: github.event.action == 'closed'${sameRepository}\n`;
			const ungatedDeployIf = `    if: github.event.action != 'closed'${sameRepository}\n`;
			const excluded = gatedWith("vars.HARPER_PREVIEW_TARGET != ''", ungated.replace(cleanupIf, ungatedDeployIf));
			assert.deepStrictEqual(check(excluded), {
				...clean,
				unverified: [
					`that a closed pull request's preview is dropped before it expires, since job "cleanup" does not run when a pull request closes`,
				],
			});
		});

		it('reads a test of the event action in any case, and with properties in brackets', () => {
			const cleanupIf =
				"    if: vars.HARPER_PREVIEW_TARGET != '' && github.event.action == 'closed' && github.event.pull_request.head.repo.full_name == github.repository\n";
			const withActionTest = (test) =>
				starter.replace(cleanupIf, cleanupIf.replace("github.event.action == 'closed'", test));
			for (const test of ["github['event']['action'] == 'closed'", "'CLOSED' == GitHub.Event.Action"]) {
				assert.deepStrictEqual(check(withActionTest(test)), { problems: [], unverified: [], unsafe: [] }, test);
			}
			assert.deepStrictEqual(check(withActionTest("github.event['action'] != 'closed'")).unverified, [
				`that a closed pull request's preview is dropped before it expires, since job "cleanup" does not run when a pull request closes`,
			]);
		});

		it("accepts a checkout of the workflow's own branch, and cannot read a ref given as an expression", () => {
			assert.deepStrictEqual(check(withDeployStep('      - uses: actions/checkout@v5\n')).problems, []);
			const expression = withDeployStep(
				'      - uses: actions/checkout@v5\n        with:\n          ref: ${{ inputs.ref }}\n'
			);
			assert.deepStrictEqual(check(expression).unsafe, [
				'that job "deploy"\'s checkout ref (${{ inputs.ref }}) is not the pull request\'s head',
			]);
			for (const ref of ['${{ vars.PR_REF }}', '${{ secrets.PR_REF }}']) {
				const hidden = withDeployStep(`      - uses: actions/checkout@v5\n        with:\n          ref: ${ref}\n`);
				assert.strictEqual(check(hidden).unsafe.length, 1, ref);
			}
		});

		it('quotes the app and domain, so YAML reads back exactly the values setup was given', () => {
			for (const [app, domain] of [
				['0123', '*.example.com'],
				['null', 'app.example.com'],
				['-', 'true'],
			]) {
				const parsed = YAML.parse(starterPreviewWorkflow({ app, branch: 'main', domain }));
				assert.deepStrictEqual(parsed.jobs.deploy.steps[0].with.app, app);
				assert.deepStrictEqual(parsed.jobs.deploy.steps[0].with.domain, domain);
				assert.deepStrictEqual(parsed.jobs.cleanup.steps[0].with.app, app);
			}
		});

		it('writes the options it is given into the deploy, and still passes', () => {
			const shaped = starterPreviewWorkflow({
				app: 'shop',
				branch: 'trunk',
				domain: 'previews.example.com',
				credential: true,
				shared: true,
			});
			const [deploy, cleanup] = shaped.split('  cleanup:\n');
			assert.match(
				deploy,
				/uses: HarperFast\/deploy-action@d4abfe2dc005ddc3a2466695daac2836dbb8836b # v1\.1\.0\n {8}with:\n {10}target: \$\{\{ vars\.HARPER_PREVIEW_TARGET \}\}\n {10}app: "shop"\n {10}preview: true\n {10}credential: true\n {10}domain: "previews\.example\.com"\n {10}branched_databases: false\n$/
			);
			assert.match(cleanup, /\n {10}app: "shop"\n {10}preview: true\n$/);
			assert.match(cleanup, /environment: preview-cleanup\n/);
			assert.doesNotMatch(cleanup, /concurrency|credential|domain|branched_databases/);
			assert.deepStrictEqual(check(shaped, 'trunk'), { problems: [], unverified: [], unsafe: [] });
		});
	});

	describe('roleDifference / userDifference / policyDifferences', () => {
		it('accepts records exactly as setup would create them', () => {
			assert.strictEqual(roleDifference(matchingRole(), desired().role), undefined);
			assert.strictEqual(userDifference(matchingUser(), desired().user), undefined);
			assert.deepStrictEqual(policyDifferences(matchingPolicy(), desired().policy), []);
		});

		it('treats operation lists as sets', () => {
			const role = matchingRole();
			role.permission = { ...role.permission, operations: [...CI_DEPLOY_OPERATIONS].reverse() };
			assert.strictEqual(roleDifference(role, desired().role), undefined);
		});

		it('flags a role missing one of the operations', () => {
			const role = matchingRole();
			role.permission = { ...role.permission, operations: ['deploy_component', 'get_job'] };
			assert.match(roleDifference(role, desired().role), /its operations are/);
		});

		it('flags a role with more authority than deploying', () => {
			const role = matchingRole();
			assert.match(roleDifference({ ...role, permission: { super_user: true } }, desired().role), /super_user/);
			assert.match(
				roleDifference({ ...role, permission: { ...role.permission, data: { tables: {} } } }, desired().role),
				/database permissions \(data\)/
			);
			assert.match(
				roleDifference(
					{ ...role, permission: { ...role.permission, operations: [...CI_DEPLOY_OPERATIONS, 'add_user'] } },
					desired().role
				),
				/its operations are/
			);
		});

		it('flags a role that sets structure_user or cluster_user', () => {
			const role = matchingRole();
			for (const flag of ['structure_user', 'cluster_user']) {
				assert.strictEqual(
					roleDifference({ ...role, permission: { ...role.permission, [flag]: true } }, desired().role),
					`it sets ${flag}`
				);
			}
		});

		it('flags a user in another role, or one someone deactivated', () => {
			assert.match(userDifference({ ...matchingUser(), role: { role: 'other' } }, desired().user), /in role "other"/);
			assert.match(userDifference({ ...matchingUser(), active: false }, desired().user), /inactive/);
		});

		it('names every claim that differs, including one only the stored policy has', () => {
			const stored = matchingPolicy();
			stored.claims = { ...stored.claims, environment: 'staging', ref: 'refs/heads/main' };
			const differences = policyDifferences(stored, desired().policy);
			assert.ok(differences.some((line) => /claim environment is "staging"/.test(line)));
			assert.ok(differences.some((line) => /claim ref is "refs\/heads\/main"/.test(line)));
		});

		it('flags a disabled policy, so setup cannot quietly undo a revocation', () => {
			assert.deepStrictEqual(policyDifferences({ ...matchingPolicy(), enabled: false }, desired().policy), [
				'it is disabled',
			]);
		});
	});

	describe('planReconcile', () => {
		it('creates everything on an empty cluster', () => {
			assert.deepStrictEqual(planReconcile({ roles: [], users: [], policies: [] }, desired()), {
				role: 'create',
				user: 'create',
				policy: 'create',
				conflicts: [],
			});
		});

		it("refuses, before writing, a policy another component's policy would make the exchange refuse", () => {
			const api = { ...matchingPolicy(), id: 'github-actions-api', user: 'api-ci-deploy' };
			const plan = planReconcile({ roles: [], users: [], policies: [api] }, desired());
			assert.match(
				plan.conflicts.join(),
				/Trust policy "github-actions-api", for user "api-ci-deploy", can match the same runs/
			);
			for (const skipped of [{ enabled: false }, { exchangeable: false }]) {
				const plan = planReconcile({ roles: [], users: [], policies: [{ ...api, ...skipped }] }, desired());
				assert.deepStrictEqual(plan.conflicts, [], 'the exchange would not count this policy');
			}
			const deleted = {
				...api,
				exchangeable: true,
				invalid_reason: "names user 'api-ci-deploy', which does not exist",
			};
			const counted = planReconcile({ roles: [], users: [], policies: [deleted] }, desired());
			assert.strictEqual(counted.conflicts.length, 1, 'the exchange refuses before it resolves the user');
		});

		it('leaves records that already match, so a rerun changes nothing', () => {
			const plan = planReconcile(
				{ roles: [matchingRole()], users: [matchingUser()], policies: [matchingPolicy()] },
				desired()
			);
			assert.deepStrictEqual(plan, { role: 'keep', user: 'keep', policy: 'keep', conflicts: [] });
		});

		it('finishes a partial setup: creates only what is missing', () => {
			const plan = planReconcile({ roles: [matchingRole()], users: [], policies: [] }, desired());
			assert.deepStrictEqual(plan, { role: 'keep', user: 'create', policy: 'create', conflicts: [] });
		});

		it('refuses every conflict at once, and says how to replace a policy', () => {
			const plan = planReconcile(
				{
					roles: [{ ...matchingRole(), permission: { super_user: true } }],
					users: [{ ...matchingUser(), active: false }],
					policies: [{ ...matchingPolicy(), audience: 'https://other.example.com:9925/' }],
				},
				desired()
			);
			assert.strictEqual(plan.conflicts.length, 3);
			assert.match(plan.conflicts[2], /harper drop_oidc_trust id=github-actions-web/);
		});
	});

	describe('variableAction', () => {
		const audience = 'https://cluster.example.com:9925/';

		it('sets a variable the repository does not have', () => {
			assert.strictEqual(variableAction({ state: 'absent' }, audience), 'set');
		});

		it('keeps one that already names this cluster, however it is spelled', () => {
			assert.strictEqual(variableAction({ state: 'set', value: audience }, audience), 'keep');
			assert.strictEqual(variableAction({ state: 'set', value: 'https://cluster.example.com:9925' }, audience), 'keep');
		});

		// The repository deploys there today; replacing it would move every workflow that reads it.
		it('leaves one that names another cluster', () => {
			assert.strictEqual(
				variableAction({ state: 'set', value: 'https://other.example.com:9925/' }, audience),
				'conflict'
			);
			assert.strictEqual(variableAction({ state: 'set', value: 'not a url' }, audience), 'conflict');
		});

		it('does not write a variable it could not read', () => {
			assert.strictEqual(variableAction({ state: 'unknown', reason: 'HTTP 403' }, audience), 'unknown');
		});
	});

	describe('withoutCredentials', () => {
		it('drops a user and password from a URL it prints', () => {
			assert.strictEqual(
				withoutCredentials('https://admin:secret@other.example.com:9925/'),
				'https://other.example.com:9925/'
			);
			assert.strictEqual(withoutCredentials('admin:secret@other.example.com:9925'), 'other.example.com:9925');
			assert.strictEqual(
				withoutCredentials('https:///admin:secret@other.example.com:9925/'),
				'https://other.example.com:9925/'
			);
			assert.strictEqual(withoutCredentials('admin:se@cret@other.example.com:9925'), 'other.example.com:9925');
		});

		it('leaves anything else as it is', () => {
			assert.strictEqual(withoutCredentials('https://other.example.com:9925/'), 'https://other.example.com:9925/');
			assert.strictEqual(withoutCredentials('not a url'), 'not a url');
			assert.strictEqual(withoutCredentials('https://other.example.com/a@b'), 'https://other.example.com/a@b');
		});
	});

	describe('passesTargetToDeployAction', () => {
		const NAME = 'HARPER_PREVIEW_TARGET';
		const starter = starterPreviewWorkflow({ app: 'shop', branch: 'main' });
		const withTarget = (target) => starter.replaceAll(`target: \${{ vars.${NAME} }}`, `target: ${target}`);

		it("finds the starter, and either way of naming the variable in the action's target", () => {
			assert.strictEqual(passesTargetToDeployAction(starter, NAME), true);
			assert.strictEqual(passesTargetToDeployAction(withTarget(`\${{ vars['${NAME}'] }}`), NAME), true);
			// GitHub refuses a double-quoted string, so this is not evidence either way.
			assert.strictEqual(passesTargetToDeployAction(withTarget(`\${{ vars["${NAME}"] }}`), NAME), undefined);
			assert.strictEqual(
				passesTargetToDeployAction(withTarget("${{ vars[format('HARPER_{0}', 'PREVIEW_TARGET')] }}"), NAME),
				undefined
			);
			assert.strictEqual(passesTargetToDeployAction(withTarget(`\${{ ((vars.${NAME})) }}`), NAME), true);
		});

		it("does not count the variable anywhere but the action's target", () => {
			assert.notStrictEqual(withTarget('https://cluster.example.com:9925/'), starter);
			assert.strictEqual(passesTargetToDeployAction(withTarget('https://cluster.example.com:9925/'), NAME), false);
			assert.strictEqual(passesTargetToDeployAction(withTarget(`\${{ vars.${NAME}_OTHER }}`), NAME), false);
			assert.strictEqual(
				passesTargetToDeployAction(starter.replaceAll('HarperFast/deploy-action@', 'acme/deploy@'), NAME),
				false
			);
			assert.strictEqual(passesTargetToDeployAction('not: [valid', NAME), false);
			assert.strictEqual(
				passesTargetToDeployAction(withTarget(`https://cluster.example.com:9925/vars.${NAME}/`), NAME),
				false
			);
			assert.strictEqual(passesTargetToDeployAction(withTarget(`https://\${{ vars.${NAME} }}/`), NAME), undefined);
			assert.strictEqual(
				passesTargetToDeployAction(withTarget(`\${{ format('https://{0}/', vars.${NAME}) }}`), NAME),
				undefined
			);
			const computedFromEnv = viaWorkflowEnv("${{ format('{0}/', env.PREVIEW_URL) }}");
			assert.strictEqual(passesTargetToDeployAction(computedFromEnv, NAME), undefined);
		});

		it('follows the target through an env entry of the step, job or workflow', () => {
			const viaEnv = (env) =>
				withTarget('${{ env.PREVIEW_URL }}').replace('\non:\n', `\nenv:\n  PREVIEW_URL: ${env}\non:\n`);
			assert.strictEqual(passesTargetToDeployAction(viaEnv(`\${{ vars.${NAME} }}`), NAME), true);
			assert.strictEqual(passesTargetToDeployAction(viaEnv('https://cluster.example.com:9925/'), NAME), false);
			assert.strictEqual(
				passesTargetToDeployAction(
					withTarget("${{ env['PREVIEW_URL'] }}").replace(
						'\non:\n',
						`\nenv:\n  PREVIEW_URL: \${{ vars.${NAME} }}\non:\n`
					),
					NAME
				),
				true
			);
		});

		it('reads a step env entry against the environment it inherits, as the runner does', () => {
			const shadowed = withTarget('${{ env.PREVIEW_URL }}')
				.replace('\non:\n', `\nenv:\n  PREVIEW_URL: \${{ vars.${NAME} }}\non:\n`)
				.replaceAll(
					'        uses: HarperFast/deploy-action@',
					'        env:\n          PREVIEW_URL: ${{ env.PREVIEW_URL }}\n        uses: HarperFast/deploy-action@'
				);
			assert.match(shadowed, /env:\n {10}PREVIEW_URL/);
			assert.strictEqual(passesTargetToDeployAction(shadowed, NAME), true);
		});

		const viaWorkflowEnv = (target) =>
			withTarget(target).replace('\non:\n', `\nenv:\n  PREVIEW_URL: \${{ vars.${NAME} }}\non:\n`);
		const withStepEnv = (content, env) =>
			content.replaceAll(
				'        uses: HarperFast/deploy-action@',
				`        env:\n          ${env}\n        uses: HarperFast/deploy-action@`
			);
		const onRunner = (content, runsOn) =>
			content.replaceAll('    runs-on: ubuntu-latest\n', `    runs-on: ${runsOn}\n`);

		it('reads the variable, the env context and the target input in any case, as GitHub does', () => {
			assert.strictEqual(passesTargetToDeployAction(withTarget('${{ VARS.harper_preview_target }}'), NAME), true);
			assert.strictEqual(passesTargetToDeployAction(withTarget("${{ Vars['Harper_Preview_Target'] }}"), NAME), true);
			assert.strictEqual(passesTargetToDeployAction(viaWorkflowEnv('${{ ENV.PREVIEW_URL }}'), NAME), true);
			assert.strictEqual(passesTargetToDeployAction(viaWorkflowEnv("${{ Env['PREVIEW_URL'] }}"), NAME), true);
			for (const input of ['Target', 'TARGET']) {
				const spelled = starter.replaceAll('          target: ', `          ${input}: `);
				assert.notStrictEqual(spelled, starter);
				assert.strictEqual(passesTargetToDeployAction(spelled, NAME), true, input);
			}
		});

		it("reads env names as the job's runner does: exactly on Linux and macOS, ignoring case on Windows", () => {
			const otherCase = viaWorkflowEnv('${{ env.preview_url }}');
			for (const [runsOn, verdict] of [
				['ubuntu-latest', false],
				['ubuntu-24.04-arm', false],
				['macos-15-xlarge', false],
				['windows-latest', true],
				['windows-11-arm', true],
				['{ group: deployers, labels: [windows-2025] }', undefined],
				['[self-hosted, windows-latest]', undefined],
				['[deployers, windows-latest]', undefined],
				['[windows-latest]', true],
				['windows-2099', undefined],
				['macos-latest-intel', undefined],
				['Ubuntu-24.04', false],
				['ubuntu-26.04', false],
				['ubuntu-26.04-arm', false],
				['macos-26', false],
				['macos-26-intel', false],
				['macos-26-large', false],
				['xcode-27', false],
				['windows-2025-vs2026', true],
				['windows-11-vs2026-arm', true],
				['ubuntu-28.04', undefined],
				['ubuntu-99.99', undefined],
				['${{ matrix.os }}', undefined],
				['deployers', undefined],
				['windows-deploy', undefined],
				['[self-hosted, linux-large]', undefined],
				['[self-hosted, Linux, X64]', undefined],
				['[self-hosted, Windows]', undefined],
				['{ group: deployers }', undefined],
				['[ubuntu-latest, windows-latest]', undefined],
			]) {
				assert.strictEqual(passesTargetToDeployAction(onRunner(otherCase, runsOn), NAME), verdict, runsOn);
			}
			const shadowed = withStepEnv(viaWorkflowEnv('${{ env.PREVIEW_URL }}'), 'preview_url: https://other.example.com/');
			assert.strictEqual(passesTargetToDeployAction(onRunner(shadowed, 'ubuntu-latest'), NAME), true);
			assert.strictEqual(passesTargetToDeployAction(onRunner(shadowed, 'windows-latest'), NAME), false);
			assert.strictEqual(passesTargetToDeployAction(onRunner(shadowed, '${{ matrix.os }}'), NAME), undefined);
			const plainJob = `  plain:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: HarperFast/deploy-action@v1\n        with:\n          target: \${{ vars.${NAME} }}\n`;
			assert.strictEqual(
				passesTargetToDeployAction(`${onRunner(otherCase, '${{ matrix.os }}')}${plainJob}`, NAME),
				true
			);
		});

		it("takes a job as passing the variable when its runner OS's reading has a step that does", () => {
			const secondStep =
				`      - env:\n          OTHER: \${{ vars.${NAME} }}\n        uses: HarperFast/deploy-action@a4a8af4e47add946657310b546f9e483d44b5cc5\n` +
				'        with:\n          target: ${{ env.other }}\n  cleanup:\n';
			const twoSteps = withStepEnv(
				viaWorkflowEnv('${{ env.PREVIEW_URL }}'),
				'preview_url: https://other.example.com/'
			).replace('  cleanup:\n', secondStep);
			assert.strictEqual(passesTargetToDeployAction(onRunner(twoSteps, 'ubuntu-latest'), NAME), true);
			assert.strictEqual(passesTargetToDeployAction(onRunner(twoSteps, 'windows-latest'), NAME), true);
			assert.strictEqual(passesTargetToDeployAction(onRunner(twoSteps, '${{ matrix.os }}'), NAME), undefined);
		});

		it('takes a job or workflow env entry as the target only before another step or action could rewrite it', () => {
			const withStepBefore = (content, step) =>
				content.replace(/^ {6}- name: (?:Deploy|Remove) the preview\n/gm, (actionStep) => `${step}${actionStep}`);
			const checkout = '      - uses: actions/checkout@v5\n';
			const inherited = viaWorkflowEnv('${{ env.PREVIEW_URL }}');
			assert.strictEqual(passesTargetToDeployAction(inherited, NAME), true);
			const earlierPin = inherited.replaceAll(
				/deploy-action@[0-9a-f]{40}/g,
				'deploy-action@a4a8af4e47add946657310b546f9e483d44b5cc5'
			);
			assert.notStrictEqual(earlierPin, inherited);
			assert.strictEqual(passesTargetToDeployAction(earlierPin, NAME), true);
			const unpinned = inherited.replaceAll(/deploy-action@[0-9a-f]{40}/g, 'deploy-action@v1');
			assert.strictEqual(passesTargetToDeployAction(unpinned, NAME), undefined);
			for (const step of ['      - run: ./scripts/choose-endpoint.sh\n', checkout]) {
				assert.strictEqual(passesTargetToDeployAction(withStepBefore(inherited, step), NAME), undefined, step);
			}
			const actionAfter = inherited.replace(
				/^ {10}preview: true\n/gm,
				(line) => `${line}      - uses: ./.github/actions/notify\n`
			);
			assert.notStrictEqual(actionAfter, inherited);
			assert.strictEqual(passesTargetToDeployAction(actionAfter, NAME), undefined);
			// A parallel group's actions run their pre hooks at job start too; a wait, wait-all or cancel step runs none.
			const stepAfter = (step) => inherited.replace(/^ {10}preview: true\n/gm, (line) => `${line}${step}`);
			for (const [step, verdict] of [
				['      - parallel:\n          - uses: ./.github/actions/notify\n', undefined],
				['      - parallel:\n          - parallel:\n              - uses: ./.github/actions/notify\n', undefined],
				['      - parallel: ${{ fromJSON(vars.STEPS) }}\n', undefined],
				['      - parallel:\n          - run: ./scripts/notify.sh\n', true],
				[
					'      - run: ./scripts/notify.sh\n        id: notify\n        background: true\n      - wait: notify\n',
					true,
				],
				['      - wait-all:\n', true],
				['      - cancel: notify\n', true],
			]) {
				assert.strictEqual(passesTargetToDeployAction(stepAfter(step), NAME), verdict, step);
			}
			const ownEntry = withStepEnv(withTarget('${{ env.PREVIEW_URL }}'), `PREVIEW_URL: \${{ vars.${NAME} }}`);
			assert.strictEqual(passesTargetToDeployAction(withStepBefore(ownEntry, checkout), NAME), true);
			const ownAlias = withStepEnv(inherited, 'PREVIEW_URL: ${{ env.PREVIEW_URL }}');
			assert.strictEqual(passesTargetToDeployAction(withStepBefore(ownAlias, checkout), NAME), undefined);
			const disabledRun = '      - if: false\n        run: ./scripts/choose-endpoint.sh\n';
			assert.strictEqual(passesTargetToDeployAction(withStepBefore(inherited, disabledRun), NAME), true);
			assert.strictEqual(passesTargetToDeployAction(onRunner(inherited, '[self-hosted, Linux, X64]'), NAME), undefined);
			const expressionEnv = inherited.replaceAll(
				'    runs-on: ubuntu-latest\n',
				'    runs-on: ubuntu-latest\n    env: ${{ fromJSON(vars.DEPLOY_ENV) }}\n'
			);
			assert.strictEqual(passesTargetToDeployAction(expressionEnv, NAME), undefined);
			const unset = withTarget('${{ env.CLUSTER }}');
			assert.strictEqual(passesTargetToDeployAction(unset, NAME), false);
			assert.strictEqual(passesTargetToDeployAction(withStepBefore(unset, checkout), NAME), undefined);
		});

		it('skips a job or step whose condition is literally false', () => {
			const disabledSteps = starter.replaceAll(
				'        uses: HarperFast/deploy-action@',
				'        if: false\n        uses: HarperFast/deploy-action@'
			);
			assert.strictEqual(passesTargetToDeployAction(disabledSteps, NAME), false);
			assert.strictEqual(
				passesTargetToDeployAction(starter.replace(/^ {4}if: .*$/gm, '    if: ${{ (false) }}'), NAME),
				false
			);
			assert.strictEqual(
				passesTargetToDeployAction(starter.replace(/^ {4}if: .*$/gm, '    if: false || true'), NAME),
				true
			);
		});

		it('cannot tell what an env or with: mapping holds when a key of it is an expression', () => {
			const inherited = viaWorkflowEnv('${{ env.PREVIEW_URL }}');
			assert.strictEqual(passesTargetToDeployAction(inherited, NAME), true);
			const envKey = inherited.replace('\nenv:\n', '\nenv:\n  ${{ vars.EXTRA_NAME }}: https://other.example.com/\n');
			assert.strictEqual(passesTargetToDeployAction(envKey, NAME), undefined);
			const withKey = starter.replaceAll(
				'          app: "shop"\n',
				'          app: "shop"\n          ${{ vars.INPUT_NAME }}: x\n'
			);
			assert.notStrictEqual(withKey, starter);
			assert.strictEqual(passesTargetToDeployAction(withKey, NAME), undefined);
			const stepEnvKey = withStepEnv(
				viaWorkflowEnv('${{ env.PREVIEW_URL }}'),
				"${{ format('PREVIEW_{0}', 'URL') }}: https://other.example.com/"
			);
			assert.strictEqual(passesTargetToDeployAction(stepEnvKey, NAME), undefined);
		});

		it('cannot tell what a reusable workflow it calls deploys, whatever it hands it', () => {
			const reusable = (condition = '') =>
				`on: pull_request_target\njobs:\n  deploy:\n${condition}    uses: ./.github/workflows/deploy.yaml\n    with:\n      target: \${{ vars.${NAME} }}\n`;
			assert.strictEqual(passesTargetToDeployAction(reusable(), NAME), undefined);
			assert.strictEqual(passesTargetToDeployAction(reusable('    if: false\n'), NAME), false);
			// The called workflow can read the variable itself.
			assert.strictEqual(passesTargetToDeployAction(reusable().replace(NAME, 'OTHER_NAME'), NAME), undefined);
			const handedNothing = reusable().replace(/ {4}with:\n.*\n/, '');
			assert.notStrictEqual(handedNothing, reusable());
			assert.strictEqual(passesTargetToDeployAction(handedNothing, NAME), undefined);
			const recursive = reusable().replace(/ {4}with:\n.*\n/, '    with: &inputs\n      self: *inputs\n');
			assert.notStrictEqual(recursive, reusable());
			assert.strictEqual(passesTargetToDeployAction(recursive, NAME), undefined);
			assert.strictEqual(
				passesTargetToDeployAction(`${starter}${reusable().split('jobs:\n')[1].replace('deploy:', 'other:')}`, NAME),
				true
			);
			const cliOnly =
				'on: push\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npx harper deploy\n' +
				'        id: deploy\n        background: true\n      - wait: deploy\n      - wait-all: true\n      - cancel: deploy\n';
			assert.strictEqual(passesTargetToDeployAction(cliOnly, NAME), false);
			assert.strictEqual(
				passesTargetToDeployAction(reusable().replace(`vars.${NAME}`, "vars[format('{0}', 'X')]"), NAME),
				undefined
			);
			assert.strictEqual(
				passesTargetToDeployAction(reusable().replace(`vars.${NAME}`, 'toJSON(vars)'), NAME),
				undefined
			);
			const grouped = starter.replace(
				/^ {6}- name: (Deploy|Remove) the preview\n/m,
				(step) => `      - parallel:\n          - name: x\n            run: echo\n${step}`
			);
			assert.notStrictEqual(grouped, starter);
			assert.strictEqual(passesTargetToDeployAction(grouped, NAME), true);
			const inGroup = (content) =>
				content.replace(
					/^ {6}- name: (?:Deploy|Remove) the preview\n(?: {8,}.*\n)*/gm,
					(step) => `      - parallel:\n${step.replace(/^(?=.)/gm, '    ')}`
				);
			assert.notStrictEqual(inGroup(starter), starter);
			assert.strictEqual(passesTargetToDeployAction(inGroup(starter), NAME), true);
			assert.strictEqual(
				passesTargetToDeployAction(inGroup(viaWorkflowEnv('${{ env.PREVIEW_URL }}')), NAME),
				undefined
			);
			const runsOnly =
				'on: push\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - parallel:\n' +
				'          - run: npm test\n          - run: npx harper deploy\n';
			assert.strictEqual(passesTargetToDeployAction(runsOnly, NAME), false);
			const sharedList =
				runsOnly.replace('      - parallel:\n', '      - parallel: &tests\n') + '      - parallel: *tests\n';
			assert.strictEqual(passesTargetToDeployAction(sharedList, NAME), false);
			const selfHolding =
				runsOnly.replace('      - parallel:\n', '      - &group\n        parallel:\n') + '          - *group\n';
			assert.strictEqual(passesTargetToDeployAction(selfHolding, NAME), undefined);
		});

		it('takes a step env entry of the same name, even an empty one, over the one it shadows', () => {
			for (const value of ['https://other.example.com/', "''", '']) {
				const shadowed = withStepEnv(viaWorkflowEnv('${{ env.PREVIEW_URL }}'), `PREVIEW_URL: ${value}`);
				assert.strictEqual(passesTargetToDeployAction(shadowed, NAME), false, value);
			}
		});
	});

	describe('the HARPER_CLI_TARGET variable, read before anything is created (harper#3806)', () => {
		const saved = {};
		let directory;
		let operations;

		beforeEach(async () => {
			Object.assign(saved, {
				cliOperations: cliOperationsModule.cliOperations,
				PATH: process.env.PATH,
				log: console.log,
				fetch: globalThis.fetch,
				cwd: process.cwd(),
			});
			directory = undefined;
			directory = await fs.mkdtemp(path.join(os.tmpdir(), 'deploy-setup-variable-'));
			await fs.mkdir(path.join(directory, 'bin'));
			globalThis.fetch = async () => {
				throw new Error('offline');
			};
			process.env.PATH = `${path.join(directory, 'bin')}${path.delimiter}${process.env.PATH}`;
			process.chdir(directory);
			console.log = () => {};
			operations = [];
			cliOperationsModule.cliOperations = async (request) => {
				operations.push(request.operation);
				if (request.operation === 'list_oidc_trust')
					return { resolvedTarget: 'https://cluster.example.com:9925/', policies: [] };
				return [];
			};
		});

		afterEach(async () => {
			cliOperationsModule.cliOperations = saved.cliOperations;
			process.env.PATH = saved.PATH;
			console.log = saved.log;
			globalThis.fetch = saved.fetch;
			process.chdir(saved.cwd);
			if (directory) await fs.rm(directory, { recursive: true, force: true });
		});

		const writeGh = (variable) =>
			fs.writeFile(
				path.join(directory, 'bin', 'gh'),
				'#!/bin/sh\ncase "$*" in\n  auth*) exit 1 ;;\n' +
					`  *actions/variables*) ${variable} ;;\n` +
					`  *) echo '${JSON.stringify({ id: 1, full_name: 'acme/app', default_branch: 'main', private: true, permissions: { push: true } })}' ;;\n` +
					'esac\n',
				{ mode: 0o755 }
			);

		it('stops before it creates the role, user or trust policy when the variable names another cluster', async () => {
			await writeGh('echo https://other.example.com:9925/');
			await assert.rejects(
				setupGithubActions({ repo: 'acme/app', repository_id: '1' }, {}, 'app'),
				/The HARPER_CLI_TARGET variable on acme\/app is https:\/\/other\.example\.com:9925\/, so its workflows deploy there\.[\s\S]*Nothing was changed\./
			);
			assert.deepStrictEqual(
				operations.filter((operation) => operation.startsWith('add_')),
				[]
			);
		});

		it('goes on, as before, when it cannot read the variable', async () => {
			await writeGh('echo "gh: To get started, please run: gh auth login" >&2; exit 4');
			await assert.rejects(
				setupGithubActions({ repo: 'acme/app', repository_id: '1' }, {}, 'app'),
				/Trust policy "github-actions-app" did not verify|repository variable was not set/
			);
			assert.deepStrictEqual(
				operations.filter((operation) => operation.startsWith('add_')),
				['add_role', 'add_user', 'add_oidc_trust']
			);
		});
	});

	describe('a checkout workflow that passes HARPER_CLI_TARGET to HarperFast/deploy-action', () => {
		const WORKFLOW = path.join('.github', 'workflows', 'deploy.yaml');
		const deployWorkflow = (target = '${{ vars.HARPER_CLI_TARGET }}', runsOn = 'ubuntu-latest') =>
			'name: Deploy\non:\n  push:\n    branches: [main]\npermissions: {}\nenv:\n  CLUSTER: ${{ vars.HARPER_CLI_TARGET }}\n' +
			`jobs:\n  deploy:\n    runs-on: ${runsOn}\n    environment: production\n    permissions:\n      id-token: write\n` +
			'    steps:\n      - uses: actions/checkout@v5\n' +
			`      - uses: HarperFast/deploy-action@a4a8af4e47add946657310b546f9e483d44b5cc5\n        with:\n          target: ${target}\n          app: app\n`;
		const withStepCluster = (workflow) =>
			workflow.replace(
				'      - uses: HarperFast/deploy-action@',
				'      - env:\n          CLUSTER: ${{ vars.HARPER_CLI_TARGET }}\n        uses: HarperFast/deploy-action@'
			);
		const saved = {};
		let directory;
		let operations;
		let printed;
		let resolvedTarget;
		let policy;

		beforeEach(async () => {
			Object.assign(saved, {
				cliOperations: cliOperationsModule.cliOperations,
				PATH: process.env.PATH,
				GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
				log: console.log,
				fetch: globalThis.fetch,
				cwd: process.cwd(),
			});
			directory = await fs.mkdtemp(path.join(os.tmpdir(), 'deploy-setup-action-'));
			await fs.mkdir(path.join(directory, 'bin'));
			await fs.mkdir(path.join(directory, path.dirname(WORKFLOW)), { recursive: true });
			globalThis.fetch = async () => {
				throw new Error('offline');
			};
			process.env.PATH = `${path.join(directory, 'bin')}${path.delimiter}${process.env.PATH}`;
			// The checkout names its repository as a CI runner's does, so setup reads its workflow file.
			process.env.GITHUB_REPOSITORY = 'acme/app';
			process.chdir(directory);
			printed = [];
			console.log = (...args) => printed.push(args.join(' '));
			operations = [];
			resolvedTarget = 'https://cluster.example.com:9925/';
			policy = undefined;
			cliOperationsModule.cliOperations = async (request) => {
				operations.push(request.operation);
				if (request.operation === 'list_oidc_trust') return { resolvedTarget, policies: policy ? [policy] : [] };
				if (request.operation === 'add_oidc_trust') {
					policy = { ...request, enabled: true };
					return {};
				}
				return [];
			};
		});

		afterEach(async () => {
			cliOperationsModule.cliOperations = saved.cliOperations;
			process.env.PATH = saved.PATH;
			if (saved.GITHUB_REPOSITORY === undefined) delete process.env.GITHUB_REPOSITORY;
			else process.env.GITHUB_REPOSITORY = saved.GITHUB_REPOSITORY;
			console.log = saved.log;
			globalThis.fetch = saved.fetch;
			process.chdir(saved.cwd);
			if (directory) await fs.rm(directory, { recursive: true, force: true });
		});

		const absentVariable = 'echo "gh: Not Found (HTTP 404)" >&2; exit 1';
		const writeGh = (variable, create = 'exit 0') =>
			fs.writeFile(
				path.join(directory, 'bin', 'gh'),
				`#!/bin/sh\necho "$*" >> '${path.join(directory, 'gh.log')}'\ncase "$*" in\n  auth*) exit 1 ;;\n` +
					`  *"-X POST"*actions/variables*) ${create} ;;\n` +
					`  *actions/variables*) ${variable} ;;\n` +
					`  *) echo '${JSON.stringify({ id: 1, full_name: 'acme/app', default_branch: 'main', private: true, permissions: { push: true } })}' ;;\n` +
					'esac\n',
				{ mode: 0o755 }
			);
		const variableWrites = async () =>
			(await fs.readFile(path.join(directory, 'gh.log'), 'utf8').catch(() => ''))
				.split('\n')
				.filter((call) => call.includes('-X POST'));
		const writes = () => operations.filter((operation) => operation.startsWith('add_'));
		const setup = () => setupGithubActions({ repo: 'acme/app', repository_id: '1' }, {}, 'app');

		it('refuses, changing nothing, a target the action refuses, as harper preview setup does', async () => {
			await fs.writeFile(path.join(directory, WORKFLOW), deployWorkflow());
			await writeGh(absentVariable);
			resolvedTarget = 'http://cluster.example.com:9925/';
			await assert.rejects(
				setup(),
				new RegExp(
					'^Error: \\.github/workflows/deploy\\.yaml runs HarperFast/deploy-action, which refuses an http:// target other ' +
						'than a loopback address, so it could never reach http://cluster\\.example\\.com:9925/\\. Run setup ' +
						"against the cluster's https:// URL, or change \\.github/workflows/deploy\\.yaml\\. Nothing was changed\\.$"
				)
			);
			assert.deepStrictEqual(writes(), []);
			assert.deepStrictEqual(await variableWrites(), []);

			await fs.writeFile(
				path.join(directory, WORKFLOW),
				withStepCluster(deployWorkflow('${{ ENV.CLUSTER }}')).replace('          target: ', '          Target: ')
			);
			await assert.rejects(setup(), /runs HarperFast\/deploy-action, which refuses an http:\/\/ target/);
			assert.deepStrictEqual(writes(), []);
		});

		it('refuses, changing nothing, a variable naming this cluster in a form the action refuses', async () => {
			await fs.writeFile(path.join(directory, WORKFLOW), deployWorkflow());
			await writeGh('echo cluster.example.com:9925');
			await assert.rejects(
				setup(),
				new RegExp(
					'^Error: The HARPER_CLI_TARGET variable on acme/app names this cluster as cluster\\.example\\.com:9925, but ' +
						'\\.github/workflows/deploy\\.yaml passes it to HarperFast/deploy-action, which takes only a URL, https:// ' +
						'unless the host is a loopback address, with no user or password in it\\. Set it with:\\n {2}gh variable ' +
						'set HARPER_CLI_TARGET --repo acme/app --body https://cluster\\.example\\.com:9925/\\nNothing was changed\\.$'
				)
			);
			assert.deepStrictEqual(writes(), []);
		});

		it('reports a variable the action refuses that appears while setup runs', async () => {
			await fs.writeFile(path.join(directory, WORKFLOW), deployWorkflow());
			const marker = path.join(directory, 'created.marker');
			// Another writer creates it between setup's last read and its create.
			await writeGh(
				`if [ -f '${marker}' ]; then echo cluster.example.com:9925; else ${absentVariable}; fi`,
				`touch '${marker}'; echo "gh: Already exists (HTTP 422)" >&2; exit 1`
			);
			await assert.rejects(
				setup(),
				/^Error: The cluster is set up\. The HARPER_CLI_TARGET variable on acme\/app names this cluster as cluster\.example\.com:9925, but \.github\/workflows\/deploy\.yaml passes it to HarperFast\/deploy-action/
			);
			assert.deepStrictEqual(writes(), ['add_role', 'add_user', 'add_oidc_trust']);
		});

		it('sets a loopback http:// or an https:// target, and any target for a workflow that does not pass it', async () => {
			const cases = [
				['http://127.0.0.1:9925/', deployWorkflow()],
				['https://cluster.example.com:9925/', deployWorkflow()],
				['http://cluster.example.com:9925/', deployWorkflow("${{ format('{0}/', vars.HARPER_CLI_TARGET) }}")],
				[
					'http://cluster.example.com:9925/',
					deployWorkflow().replace(/ {6}- uses: HarperFast[\s\S]*$/, '      - run: npx harper deploy\n'),
				],
			];
			for (const [target, workflow] of cases) {
				await fs.writeFile(path.join(directory, WORKFLOW), workflow);
				await fs.rm(path.join(directory, 'gh.log'), { force: true });
				await writeGh(absentVariable);
				resolvedTarget = target;
				policy = undefined;
				await setup();
				assert.deepStrictEqual(await variableWrites(), [
					`api --hostname github.com -X POST repos/acme/app/actions/variables -f name=HARPER_CLI_TARGET -f value=${target}`,
				]);
			}
		});

		it("notes, without refusing, a target that reads the variable only where the runner's OS ignores env name case", async () => {
			await fs.writeFile(
				path.join(directory, WORKFLOW),
				withStepCluster(deployWorkflow('${{ env.cluster }}', '${{ matrix.os }}'))
			);
			await writeGh(absentVariable);
			resolvedTarget = 'http://cluster.example.com:9925/';
			await setup();
			assert.match(
				printed.join('\n'),
				/Not verified from \.github\/workflows\/deploy\.yaml: whether HarperFast\/deploy-action's target there is HARPER_CLI_TARGET\. Setup reads only a target of \$\{\{ vars\.HARPER_CLI_TARGET \}\}/
			);
			assert.strictEqual((await variableWrites()).length, 1);

			await fs.writeFile(
				path.join(directory, WORKFLOW),
				withStepCluster(deployWorkflow('${{ env.cluster }}', 'windows-latest'))
			);
			await assert.rejects(setup(), /runs HarperFast\/deploy-action, which refuses an http:\/\/ target/);
		});
	});
});
