/**
 * `harper deploy setup=true provider=github-actions` against a real Harper, through the real CLI.
 *
 * Invariant: setup leaves a deploy-only role, an active user in it, and an enabled trust policy whose
 * issuer, audience and claims are exactly what a matching GitHub Actions run presents — and it only
 * ever creates. A rerun changes nothing; a record that differs, or that someone disabled, stops setup
 * before it writes, so setup can neither repurpose a role nor undo a revocation.
 *
 * `gh` is kept off PATH and the repository doesn't exist, so the GitHub lookup finds nothing and the
 * given `repository_id=` is used. Without `gh`
 * the GitHub variable cannot be set, so every run here exits 1 after the cluster part, and says so.
 *
 * Unit coverage of the derivations and the reconcile decision: unitTests/bin/deploySetupGithubActions.test.js.
 *
 * Run:
 *   npm run test:integration -- "integrationTests/security/deploy-setup-github-actions.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import assert from 'node:assert';
import { resolve, join, dirname, delimiter } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import request from 'supertest';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient } from '../apiTests/utils/client.mjs';
// @ts-expect-error lifecycle.mjs has no type declarations; runtime resolves fine
import { waitForRouteReady } from '../apiTests/utils/lifecycle.mjs';

const execFileAsync = promisify(execFile);

const FIXTURE_PATH = resolve(import.meta.dirname, 'deploy-setup-github-actions');
const HARPER_BIN = resolve(import.meta.dirname, '../../dist/bin/harper.js');
const skipSuite = process.platform === 'win32';

const COMPONENT = 'web';
const NAME = `${COMPONENT}-ci-deploy`;
const POLICY = `github-actions-${COMPONENT}`;
// GitHub owner names can't contain `_`, so this repository can never exist and its lookup finds nothing.
const REPO = 'deploy_setup_fixture/web';

interface CliResult {
	code: number;
	stdout: string;
	stderr: string;
}

suite('harper deploy setup=true provider=github-actions', { skip: skipSuite }, (ctx: ContextWithHarper) => {
	let client: ReturnType<typeof createApiClient>;
	let cliHome: string;
	let audience: string;

	const adminAuth = (): Record<string, string> => ({
		HARPER_CLI_USERNAME: ctx.harper.admin.username,
		HARPER_CLI_PASSWORD: ctx.harper.admin.password,
	});

	/** A child process: cliOperations() calls process.exit(). */
	async function runSetup(
		args: string[],
		cwd = cliHome,
		auth: Record<string, string> = adminAuth(),
		target: string[] = [`target=${ctx.harper.operationsAPIURL}`]
	): Promise<CliResult> {
		const base: Record<string, string | undefined> = { ...process.env };
		for (const key of Object.keys(base)) {
			if (key.startsWith('HARPER_CLI_') || key.startsWith('CLI_TARGET_')) delete base[key];
		}
		delete base.ACTIONS_ID_TOKEN_REQUEST_URL;
		delete base.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
		delete base.NODE_OPTIONS;
		delete base.DOTENV_CONFIG_PATH;
		// A CI runner sets it, and it names the checkout's repository; each test names its own.
		delete base.GITHUB_REPOSITORY;
		const setupArgs = [
			'deploy',
			'setup=true',
			'provider=github-actions',
			...target,
			`repo=${REPO}`,
			'repository_id=67890',
			...args,
		];
		try {
			const { stdout, stderr } = await execFileAsync(process.execPath, [HARPER_BIN, ...setupArgs], {
				cwd,
				env: {
					...base,
					HOME: cliHome,
					USERPROFILE: cliHome,
					// Only node's own directory: no `gh`, so nothing reaches GitHub.
					PATH: dirname(process.execPath),
					...auth,
				},
				timeout: 30_000,
			});
			return { code: 0, stdout, stderr };
		} catch (err: any) {
			const code = typeof err.code === 'number' ? err.code : 1;
			return { code, stdout: err.stdout ?? '', stderr: err.stderr ?? `${err.code}: ${err.message}` };
		}
	}

	async function op(body: Record<string, unknown>) {
		return (await client.req().send(body).expect(200)).body;
	}

	const findRole = async () => ((await op({ operation: 'list_roles' })) as any[]).find((r) => r.role === NAME);
	const findUser = async () => ((await op({ operation: 'list_users' })) as any[]).find((u) => u.username === NAME);
	const findPolicy = async () =>
		((await op({ operation: 'list_oidc_trust' })).policies as any[]).find((p) => p.id === POLICY);

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			harperBinPath: HARPER_BIN,
			config: { authentication: { authorizeLocal: false } },
			env: {},
		});
		client = createApiClient(ctx.harper);
		cliHome = join(ctx.harper.dataRootDir, 'deploy-setup-cli-home');
		await mkdir(cliHome, { recursive: true });
		await waitForRouteReady(client, '/FirstTable/', 120_000);
		const url = new URL(ctx.harper.operationsAPIURL);
		audience = `${url.protocol}//${url.hostname}:${url.port}/`;
	});

	after(async () => {
		await teardownHarper(ctx);
	});

	test('CONTROL: a no-credentials call is refused, so setup authenticates as the admin it is given', async () => {
		const res = await request(ctx.harper.operationsAPIURL).post('/').send({ operation: 'describe_all' });
		assert.strictEqual(res.status, 401, `authorizeLocal escape: got ${res.status} ${res.text}`);
	});

	test('creates the role, user and policy the workflow needs, then reports the unset variable', async () => {
		const { code, stdout, stderr } = await runSetup([`project=${COMPONENT}`]);
		assert.strictEqual(code, 1, `expected exit 1 (no gh). stdout=${stdout} stderr=${stderr}`);
		assert.match(stdout, new RegExp(`Created role ${NAME}, user ${NAME}, trust policy ${POLICY}`));
		assert.match(stderr, /The cluster is set up, but the HARPER_CLI_TARGET repository variable was not set/);
		assert.match(stderr, new RegExp(`gh variable set HARPER_CLI_TARGET --repo ${REPO} --body ${audience}`));

		const role = await findRole();
		assert.deepStrictEqual(role.permission.operations.sort(), [
			'deploy_component',
			'get_deployment',
			'get_job',
			'registration_info',
		]);
		assert.notStrictEqual(role.permission.super_user, true);

		const user = await findUser();
		assert.strictEqual(user.role.role, NAME);
		assert.strictEqual(user.active, true);

		const policy = await findPolicy();
		assert.strictEqual(policy.issuer, 'https://token.actions.githubusercontent.com');
		assert.strictEqual(policy.audience, audience);
		assert.strictEqual(policy.user, NAME);
		assert.deepStrictEqual(policy.claims, {
			repository_id: '67890',
			workflow_ref: `${REPO}/.github/workflows/deploy.yaml@refs/heads/main`,
			environment: 'production',
		});
		assert.deepStrictEqual(policy.operations.sort(), [
			'deploy_component',
			'get_deployment',
			'get_job',
			'registration_info',
		]);
		assert.strictEqual(policy.enabled, true);
		assert.ok(!policy.invalid_reason, `unexpected invalid_reason: ${policy.invalid_reason}`);
	});

	test('a rerun changes nothing', async () => {
		const before = { role: await findRole(), user: await findUser(), policy: await findPolicy() };
		const { code, stdout } = await runSetup([`project=${COMPONENT}`]);
		assert.strictEqual(code, 1);
		assert.match(stdout, /Everything already matched; nothing was changed/);
		assert.deepStrictEqual({ role: await findRole(), user: await findUser(), policy: await findPolicy() }, before);
	});

	test('the role can follow its rollout but cannot read data or run other operations', async () => {
		const password = 'Deploy-Setup-Test-Pw1';
		await op({ operation: 'alter_user', username: NAME, password });
		const header = 'Basic ' + Buffer.from(`${NAME}:${password}`).toString('base64');
		const call = (body: Record<string, unknown>) =>
			request(ctx.harper.operationsAPIURL).post('/').set('Authorization', header).send(body);

		assert.strictEqual((await call({ operation: 'get_job', id: '00000000-0000-4000-8000-000000000000' })).status, 200);
		// What `harper deploy restart=rolling` waits on; an unknown id is not a refusal.
		assert.notStrictEqual(
			(await call({ operation: 'get_deployment', deployment_id: '00000000-0000-4000-8000-000000000000' })).status,
			403
		);
		// The CLI's version check before a deploy.
		assert.strictEqual((await call({ operation: 'registration_info' })).status, 200);
		assert.strictEqual((await call({ operation: 'describe_all' })).status, 403);
		assert.strictEqual((await call({ operation: 'search_by_id', table: 'FirstTable', ids: ['1'] })).status, 403);
	});

	test('a role that grants more stops setup before it writes, and is left as it was', async () => {
		const role = await findRole();
		const widened = {
			...role.permission,
			operations: ['deploy_component', 'get_deployment', 'get_job', 'registration_info', 'add_user'],
		};
		await op({ operation: 'alter_role', id: role.id, role: NAME, permission: widened });
		const policyBefore = await findPolicy();

		const { code, stderr } = await runSetup([`project=${COMPONENT}`]);
		assert.strictEqual(code, 1);
		assert.match(stderr, /Nothing was changed/);
		assert.match(stderr, new RegExp(`Role "${NAME}" already exists and its operations are`));
		assert.deepStrictEqual((await findRole()).permission.operations.sort(), [
			'add_user',
			'deploy_component',
			'get_deployment',
			'get_job',
			'registration_info',
		]);
		assert.deepStrictEqual(await findPolicy(), policyBefore);

		await op({ operation: 'alter_role', id: role.id, role: NAME, permission: role.permission });
	});

	test('a deactivated user stays deactivated: setup does not undo a revocation', async () => {
		await op({ operation: 'alter_user', username: NAME, active: false });
		const { code, stderr } = await runSetup([`project=${COMPONENT}`]);
		assert.strictEqual(code, 1);
		assert.match(stderr, new RegExp(`User "${NAME}" already exists and it is inactive`));
		assert.strictEqual((await findUser()).active, false);
		await op({ operation: 'alter_user', username: NAME, active: true });
	});

	// Setup pins a saved-login target for the rest of the run; a target carrying its own credentials
	// must not be pinned, or the later calls would go out without them.
	test('credentials in the HARPER_CLI_TARGET URL authenticate every call', async () => {
		const url = new URL(ctx.harper.operationsAPIURL);
		url.username = ctx.harper.admin.username;
		url.password = ctx.harper.admin.password;
		const { code, stdout, stderr } = await runSetup(
			// Its own environment: the same claims as the first component's policy would be refused.
			['project=userinfo', 'environment=userinfo'],
			cliHome,
			{ HARPER_CLI_TARGET: url.toString() },
			[]
		);
		assert.strictEqual(code, 1, `expected exit 1 (no gh). stdout=${stdout} stderr=${stderr}`);
		assert.match(
			stdout,
			/Created role userinfo-ci-deploy, user userinfo-ci-deploy, trust policy github-actions-userinfo/
		);
	});

	test('a second component on the same workflow stops setup, since the exchange would refuse those runs', async () => {
		const { code, stderr } = await runSetup(['project=sibling']);
		assert.strictEqual(code, 1);
		assert.match(stderr, /Nothing was changed/);
		assert.match(stderr, new RegExp(`Trust policy "${POLICY}", for user "${NAME}", can match the same runs`));
		const policies = (await op({ operation: 'list_oidc_trust' })).policies as any[];
		assert.ok(!policies.some((policy) => policy.id === 'github-actions-sibling'));
	});

	test('a workflow file that cannot match stops setup before it creates anything', async () => {
		const checkout = join(cliHome, 'mismatched-checkout');
		await mkdir(join(checkout, '.github', 'workflows'), { recursive: true });
		await writeFile(
			join(checkout, '.github', 'workflows', 'deploy.yaml'),
			'on:\n  push:\n    branches: [release]\njobs:\n  deploy:\n    environment: production\n'
		);
		// No git on the child's PATH, so the checkout names its repository the way a CI runner does.
		const { code, stderr } = await runSetup(['project=other'], checkout, { ...adminAuth(), GITHUB_REPOSITORY: REPO });
		assert.strictEqual(code, 1);
		assert.match(stderr, /deploy\.yaml cannot match the trust policy: it deploys on pushes to release, not "main"/);
		const roles = (await op({ operation: 'list_roles' })) as any[];
		assert.ok(!roles.some((r) => r.role === 'other-ci-deploy'), 'no role should have been created');
	});

	async function setupWithDeployAction(
		project: string,
		target: string,
		runsOn: string,
		env: Record<string, string> = {}
	): Promise<CliResult> {
		const checkout = join(cliHome, `${project}-checkout`);
		const strategy = runsOn.includes('matrix.os')
			? '    strategy:\n      matrix:\n        os: [ubuntu-latest, windows-latest]\n'
			: '';
		await mkdir(join(checkout, '.github', 'workflows'), { recursive: true });
		await writeFile(
			join(checkout, '.github', 'workflows', 'deploy.yaml'),
			'on:\n  push:\n    branches: [main]\nenv:\n  CLUSTER: ${{ vars.HARPER_CLI_TARGET }}\n' +
				`jobs:\n  deploy:\n    runs-on: ${runsOn}\n${strategy}    environment: ${project}\n` +
				'    permissions:\n      id-token: write\n    steps:\n' +
				'      - uses: HarperFast/deploy-action@a4a8af4e47add946657310b546f9e483d44b5cc5\n' +
				`        with:\n          Target: ${target}\n          app: ${project}\n`
		);
		return runSetup([`project=${project}`, `environment=${project}`], checkout, {
			...adminAuth(),
			GITHUB_REPOSITORY: REPO,
			...env,
		});
	}

	/** A `gh` that answers a read of the variable with `variable`, accepts a create, and logs every call. */
	async function fakeGh(name: string, variable: string): Promise<{ PATH: string; log: string }> {
		const bin = join(cliHome, `${name}-gh-bin`);
		const log = join(cliHome, `${name}-gh.log`);
		await mkdir(bin, { recursive: true });
		const repository = {
			id: 67890,
			full_name: REPO,
			default_branch: 'main',
			private: true,
			permissions: { push: true },
		};
		await writeFile(
			join(bin, 'gh'),
			`#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in\n  auth*) exit 1 ;;\n  *"-X POST"*) exit 0 ;;\n` +
				`  *actions/variables*) ${variable} ;;\n  *) echo '${JSON.stringify(repository)}' ;;\nesac\n`,
			{ mode: 0o755 }
		);
		return { PATH: `${bin}${delimiter}${dirname(process.execPath)}`, log };
	}

	test('a workflow that passes HARPER_CLI_TARGET to deploy-action goes on for a loopback target, which the action takes', async () => {
		assert.match(audience, /^http:\/\/(?:localhost|127(?:\.\d{1,3}){3}):/, 'the suite runs against a loopback address');
		const gh = await fakeGh('action', 'echo "gh: Not Found (HTTP 404)" >&2; exit 1');
		const { code, stdout, stderr } = await setupWithDeployAction(
			'action',
			'${{ vars.HARPER_CLI_TARGET }}',
			'ubuntu-latest',
			{ PATH: gh.PATH }
		);
		assert.strictEqual(code, 0, `stdout=${stdout} stderr=${stderr}`);
		assert.match(stdout, /Created role action-ci-deploy, user action-ci-deploy, trust policy github-actions-action/);
		assert.match(stdout, /✓ Set the HARPER_CLI_TARGET variable on [^\n]*\n[^\n]*✓ [^\n]* can deploy action to /);
		const posts = (await readFile(gh.log, 'utf8')).split('\n').filter((call) => call.includes('-X POST'));
		assert.deepStrictEqual(posts, [
			`api --hostname github.com -X POST repos/${REPO}/actions/variables -f name=HARPER_CLI_TARGET -f value=${audience}`,
		]);
		assert.doesNotMatch(`${stdout}\n${stderr}`, /deploy-action/);
	});

	test("notes a deploy-action target that reads the variable only where the runner's OS ignores env name case", async () => {
		const { code, stdout, stderr } = await setupWithDeployAction('noted', '${{ env.cluster }}', '${{ matrix.os }}');
		assert.strictEqual(code, 1, `exit 1 only for the unset variable (no gh). stderr=${stderr}`);
		assert.match(stdout, /Created role noted-ci-deploy/);
		assert.match(
			stdout,
			/Not verified from \.github\/workflows\/deploy\.yaml: whether HarperFast\/deploy-action's target there is HARPER_CLI_TARGET/
		);
	});

	test('a variable naming this cluster in a form deploy-action refuses stops setup before it writes anything', async () => {
		const cluster = new URL(audience);
		const gh = await fakeGh('refused', `echo '${cluster.protocol}//deployer:secret-word@${cluster.host}/'`);
		const { code, stdout, stderr } = await setupWithDeployAction(
			'refused',
			'${{ vars.HARPER_CLI_TARGET }}',
			'ubuntu-latest',
			{ PATH: gh.PATH }
		);
		assert.strictEqual(code, 1, `stdout=${stdout} stderr=${stderr}`);
		const shown = audience.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
		assert.match(
			stderr,
			new RegExp(
				`The HARPER_CLI_TARGET variable on ${REPO.replace('/', '\\/')} names this cluster as ${shown}, but ` +
					'\\.github\\/workflows\\/deploy\\.yaml passes it to HarperFast\\/deploy-action[\\s\\S]*Nothing was changed\\.'
			)
		);
		assert.doesNotMatch(`${stdout}\n${stderr}`, /secret-word/);
		const roles = (await op({ operation: 'list_roles' })) as any[];
		assert.ok(!roles.some((role) => role.role === 'refused-ci-deploy'), 'no role should have been created');
		const policies = (await op({ operation: 'list_oidc_trust' })).policies as any[];
		assert.ok(!policies.some((policy) => policy.id === 'github-actions-refused'), 'no policy should have been created');
		assert.doesNotMatch(await readFile(gh.log, 'utf8'), /-X POST/);
	});

	test("another repository's checkout is not taken as evidence about this one", async () => {
		const checkout = join(cliHome, 'other-repository-checkout');
		await mkdir(join(checkout, '.github', 'workflows'), { recursive: true });
		await writeFile(join(checkout, '.github', 'workflows', 'deploy.yaml'), 'on:\n  push:\n    branches: [release]\n');
		const { code, stdout } = await runSetup(['project=elsewhere', 'environment=elsewhere'], checkout, {
			...adminAuth(),
			GITHUB_REPOSITORY: 'deploy_setup_fixture/other',
		});
		assert.strictEqual(code, 1, 'exit 1 only for the unset variable (no gh)');
		assert.match(stdout, /This checkout is deploy_setup_fixture\/other, not deploy_setup_fixture\/web/);
		assert.match(stdout, /Created role elsewhere-ci-deploy/);
	});
});
