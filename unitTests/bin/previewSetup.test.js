'use strict';

const assert = require('node:assert');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { generateKeyPairSync } = require('node:crypto');
const YAML = require('yaml');
const {
	ACTIONS_POLICY_DOCS,
	PREVIEW_BUILD_WORKFLOW,
	previewSetup,
	starterBuildWorkflow,
	starterPreviewWorkflow,
} = require('#src/bin/previewSetup');
const { checkPreviewWorkflowFile, passesTargetToDeployAction } = require('#src/bin/deploySetupGithubActions');
const { scanPackageDirectory } = require('#src/components/packageComponent');
const micromatch = require('micromatch');
const { prompts } = require('#src/utility/interactivePrompts');
const cliOperationsModule = require('#js/bin/cliOperations');

const TARGET = 'https://cluster.example.com:9925/';
const writeNpmApp = async (directory) => {
	await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ scripts: { build: 'next build' } }));
	await fs.writeFile(path.join(directory, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
};
const WORKFLOW = path.join('.github', 'workflows', 'preview.yaml');

describe('harper preview setup (harper#3609)', () => {
	const saved = {};
	let directory;
	let cwd;
	let operations;

	const enabled = () => operations.some((request) => request.operation === 'enable_previews');
	const workflowPresent = () =>
		fs.stat(path.join(directory, WORKFLOW)).then(
			() => true,
			() => false
		);
	const setup = (extra = {}) =>
		previewSetup({ app: 'shop', repo: 'acme/shop', repository_id: '67890', write_workflow: true, ...extra });
	const repository = JSON.stringify({
		id: 67890,
		full_name: 'acme/shop',
		default_branch: 'main',
		private: true,
		permissions: { push: true },
	});
	const writeGh = (variable, repositoryAnswer = `echo '${repository}'`) =>
		fs.writeFile(
			path.join(directory, 'bin', 'gh'),
			`#!/bin/sh\ncase "$*" in\n  auth*) exit 1 ;;\n  *actions/variables*) ${variable} ;;\n  *contents/*) ${committedCopy} ;;\n  *) ${repositoryAnswer} ;;\nesac\n`,
			{ mode: 0o755 }
		);
	const absentVariable = 'echo "gh: Not Found (HTTP 404)" >&2; exit 1';
	const settableVariable = 'case "$*" in *POST*) exit 0 ;; *) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;; esac';
	// The default branch holds what the checkout holds, as if it were committed.
	const committedCopy =
		'for a; do last=$a; done; file=${last#*/contents/}; file=${file%%\\?*}; ' +
		'if [ -f "$file" ]; then cat "$file"; else echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi';

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), 'preview-setup-'));
		await fs.mkdir(path.join(directory, 'bin'));
		await writeGh(absentVariable);
		cwd = process.cwd();
		process.chdir(directory);
		Object.assign(saved, {
			cliOperations: cliOperationsModule.cliOperations,
			password: prompts.password,
			PATH: process.env.PATH,
			GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
			log: console.log,
			fetch: globalThis.fetch,
		});
		globalThis.fetch = async () => {
			throw new Error('offline');
		};
		process.env.PATH = `${path.join(directory, 'bin')}${path.delimiter}${process.env.PATH}`;
		process.env.GITHUB_REPOSITORY = 'acme/shop';
		console.log = () => {};
		operations = [];
		cliOperationsModule.cliOperations = async (request) => {
			operations.push(request);
			if (request.operation === 'get_preview_policy') return { resolvedTarget: TARGET };
			if (request.operation === 'enable_previews') return { message: 'created' };
			return { public_key: 'not used', fingerprint: 'not used' };
		};
	});

	afterEach(async () => {
		cliOperationsModule.cliOperations = saved.cliOperations;
		prompts.password = saved.password;
		process.env.PATH = saved.PATH;
		console.log = saved.log;
		globalThis.fetch = saved.fetch;
		if (saved.GITHUB_REPOSITORY === undefined) delete process.env.GITHUB_REPOSITORY;
		else process.env.GITHUB_REPOSITORY = saved.GITHUB_REPOSITORY;
		process.chdir(cwd);
		await fs.rm(directory, { recursive: true, force: true });
	});

	it('refuses, changing nothing, when the variable already names another cluster', async () => {
		await writeGh('echo https://other.example.com:9925/');
		await assert.rejects(setup(), /HARPER_PREVIEW_TARGET variable on acme\/shop is .*Nothing was changed/s);
		assert.strictEqual(enabled(), false);
		assert.strictEqual(await workflowPresent(), false);
	});

	it('refuses, changing nothing, when it cannot read the variable, unless told to go on', async () => {
		await writeGh('echo "gh: To get started, please run: gh auth login" >&2; exit 4');
		await assert.rejects(setup(), /could not read the HARPER_PREVIEW_TARGET variable.*allow_unverified=true/s);
		assert.strictEqual(enabled(), false);
		assert.strictEqual(await workflowPresent(), false);

		await assert.rejects(setup({ allow_unverified: true }), /repository variable was not set/);
		assert.strictEqual(enabled(), true);
	});

	it('keeps a starter it wrote when a later step fails, and says not to commit it until that step is done', async () => {
		await assert.rejects(
			setup({ credential: false }),
			/repository variable was not set[\s\S]*\nSetup wrote \.github\/workflows\/preview\.yaml: commit it once the steps above are done\.$/
		);
		assert.ok(await workflowPresent());

		await assert.rejects(
			setup({ write_workflow: undefined, credential: false }),
			(error) => /repository variable was not set/.test(error.message) && !/Setup wrote/.test(error.message)
		);
	});

	it('refuses, changing nothing, a branch= other than the default branch pull_request_target runs from', async () => {
		await assert.rejects(
			setup({ branch: 'release' }),
			/runs the workflow from the default branch, main, so trust policies pinned at branch=release could never match its runs\. Leave branch= out\. Nothing was changed\./
		);
		assert.strictEqual(enabled(), false);
		assert.strictEqual(await workflowPresent(), false);
	});

	it('refuses, changing nothing, a variable deploy-action would reject when the workflow passes it there', async () => {
		const refusal = (shown) =>
			new RegExp(
				`HARPER_PREVIEW_TARGET variable on acme/shop names this cluster as ${shown}, but \\.github/workflows/preview\\.yaml ` +
					'passes it to HarperFast/deploy-action, which takes only a URL, https:// unless the host is a loopback address, ' +
					'with no user or password in it\\. Set it with:\\n {2}gh variable set HARPER_PREVIEW_TARGET --repo acme/shop ' +
					'--body https://cluster\\.example\\.com:9925/\\nNothing was changed\\.'
			);
		await writeGh('echo cluster.example.com:9925');
		await assert.rejects(setup(), refusal('cluster\\.example\\.com:9925'));
		assert.strictEqual(enabled(), false);
		assert.strictEqual(await workflowPresent(), false);

		await writeGh('echo https://placeholder@cluster.example.com:9925/');
		await assert.rejects(setup(), refusal('https://cluster\\.example\\.com:9925/'));
		assert.strictEqual(enabled(), false);

		// A starter written for other options passes the variable to the action just the same.
		await fs.mkdir(path.dirname(path.join(directory, WORKFLOW)), { recursive: true });
		await fs.writeFile(
			path.join(directory, WORKFLOW),
			starterPreviewWorkflow({ app: 'shop', branch: 'main', shared: true })
		);
		await writeGh('echo cluster.example.com:9925');
		await assert.rejects(setup({ write_workflow: undefined }), refusal('cluster\\.example\\.com:9925'));
		assert.strictEqual(enabled(), false);

		await writeGh('echo https://cluster.example.com:9925');
		await setup({ write_workflow: undefined });
		assert.strictEqual(enabled(), true);
	});

	it('reports a variable deploy-action would reject that appears while setup runs', async () => {
		const marker = path.join(directory, 'enabled.marker');
		await writeGh(`if [ -f '${marker}' ]; then echo cluster.example.com:9925; else ${absentVariable}; fi`);
		const stub = cliOperationsModule.cliOperations;
		cliOperationsModule.cliOperations = async (request, ...rest) => {
			if (request.operation === 'enable_previews') await fs.writeFile(marker, '');
			return stub(request, ...rest);
		};
		await assert.rejects(
			setup(),
			/The cluster is set up\. The HARPER_PREVIEW_TARGET variable on acme\/shop names this cluster as cluster\.example\.com:9925, but \.github\/workflows\/preview\.yaml passes it to HarperFast\/deploy-action/
		);
		assert.strictEqual(enabled(), true);
	});

	it('does not take a 404 for an absent variable on a repository it could not see', async () => {
		await writeGh(absentVariable, absentVariable);
		await assert.rejects(setup(), /could not read the HARPER_PREVIEW_TARGET variable on acme\/shop/);
		assert.strictEqual(enabled(), false);
	});

	it('does not take a 404 for an absent variable when the account cannot push to the repository', async () => {
		await writeGh(absentVariable, `echo '${repository.replace('"push":true', '"push":false')}'`);
		await assert.rejects(setup(), /only to an account that can push to acme\/shop/);
		assert.strictEqual(enabled(), false);
	});

	it('refuses before it asks for a token when the variable names another cluster', async () => {
		await writeGh('echo https://other.example.com:9925/');
		let asked = false;
		prompts.password = async () => {
			asked = true;
			return 'a-token';
		};
		await assert.rejects(setup({ credential: true }), /Nothing was changed/);
		assert.strictEqual(asked, false);
	});

	it('asks for the credential before it enables anything', async () => {
		prompts.password = async () => {
			throw new Error('cancelled');
		};
		await assert.rejects(setup({ credential: true }), /cancelled/);
		assert.strictEqual(enabled(), false);
		assert.strictEqual(await workflowPresent(), false);
	});

	it('stops before it enables anything when it cannot write the workflow', async () => {
		await fs.writeFile(path.join(directory, '.github'), 'a file where the directory should be');
		await assert.rejects(setup(), /Cannot write \.github\/workflows\/preview\.yaml: .*Nothing was changed/);
		assert.strictEqual(enabled(), false);
	});

	it('stops before it enables anything when the workflow file appeared while it asked', async () => {
		prompts.password = async () => {
			await fs.mkdir(path.dirname(path.join(directory, WORKFLOW)), { recursive: true });
			await fs.writeFile(path.join(directory, WORKFLOW), 'someone else wrote this\n');
			return 'a-token';
		};
		await assert.rejects(setup({ credential: true }), /appeared while setup ran.*Nothing was changed/);
		assert.strictEqual(enabled(), false);
		assert.strictEqual(await fs.readFile(path.join(directory, WORKFLOW), 'utf8'), 'someone else wrote this\n');
	});

	it('refuses, changing nothing, to write a starter for an http:// target deploy-action cannot reach', async () => {
		const stub = cliOperationsModule.cliOperations;
		const answer = (target) => {
			cliOperationsModule.cliOperations = async (request, ...rest) =>
				request.operation === 'get_preview_policy' ? { resolvedTarget: target } : stub(request, ...rest);
		};
		answer('http://cluster.example.com:9925/');
		await assert.rejects(
			setup(),
			/refuses an http:\/\/ target other than a loopback address, so it could never reach http:\/\/cluster\.example\.com:9925\/\..*Nothing was changed/s
		);
		assert.strictEqual(enabled(), false);
		assert.strictEqual(await workflowPresent(), false);

		answer('http://127.0.0.1:9925/');
		await assert.rejects(setup({ domain: 'app.example.com' }), /repository variable was not set/);
		assert.strictEqual(enabled(), true);
		assert.ok(await workflowPresent());

		// A workflow already in the checkout that passes the variable to the action is held to the same rule.
		operations.length = 0;
		answer('http://cluster.example.com:9925/');
		await assert.rejects(
			setup({ write_workflow: undefined, domain: 'app.example.com' }),
			/\.github\/workflows\/preview\.yaml runs HarperFast\/deploy-action, which refuses an http:\/\/ target .*or change \.github\/workflows\/preview\.yaml\. Nothing was changed\./s
		);
		assert.strictEqual(enabled(), false);
	});

	describe('a starter that deploys a build (harper#4592)', () => {
		const BUILD_WORKFLOW = path.join('.github', 'workflows', PREVIEW_BUILD_WORKFLOW);
		const read = (relative) => fs.readFile(path.join(directory, relative), 'utf8');
		const exists = (relative) =>
			fs.stat(path.join(directory, relative)).then(
				() => true,
				() => false
			);
		const writeFile = async (relative, content) => {
			await fs.mkdir(path.dirname(path.join(directory, relative)), { recursive: true });
			await fs.writeFile(path.join(directory, relative), content);
		};
		const prebuiltNext =
			"'@harperfast/nextjs':\n  package: '@harperfast/nextjs'\n  prebuilt: true\ngraphqlSchema:\n  files: schema.graphql\n";
		let output;

		beforeEach(async () => {
			output = [];
			console.log = (...parts) => output.push(stripVTControlCharacters(parts.join(' ')));
			await writeGh(settableVariable);
		});

		it('both starters pass the workflow check, with nothing unverified', () => {
			for (const options of [{}, { build: true }, { build: true, domain: 'previews.example.com', shared: true }]) {
				const content = starterPreviewWorkflow({ app: 'shop', branch: 'main', ...options });
				assert.deepStrictEqual(checkPreviewWorkflowFile(content, 'main', 'preview', 'preview-cleanup'), {
					problems: [],
					unverified: [],
					unsafe: [],
				});
				assert.ok(passesTargetToDeployAction(content, 'HARPER_PREVIEW_TARGET'));
			}
			const variant = YAML.parse(starterPreviewWorkflow({ app: 'shop', branch: 'main', build: true }));
			assert.deepStrictEqual(variant.jobs.deploy.permissions, {
				'id-token': 'write',
				'pull-requests': 'write',
				'deployments': 'write',
				'actions': 'read',
			});
			assert.strictEqual(variant.jobs.deploy.steps[0].with.build_workflow, PREVIEW_BUILD_WORKFLOW);
			assert.strictEqual(variant.jobs.deploy.steps[0].with.credential, undefined);
			assert.ok(variant.jobs.cleanup, 'keeps the cleanup job');
			assert.strictEqual(variant.jobs.cleanup.permissions.actions, undefined);
		});

		it('builds the head commit with a read-only token and no identity, and uploads the app without .git or node_modules', () => {
			const build = YAML.parse(starterBuildWorkflow({ branch: 'main', nvmrc: false }));
			assert.deepStrictEqual(Object.keys(build.on), ['pull_request']);
			assert.deepStrictEqual(build.on.pull_request.branches, ['main']);
			assert.deepStrictEqual(build.permissions, { contents: 'read' });
			const job = build.jobs.build;
			assert.strictEqual(job.permissions, undefined);
			assert.match(job.if, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
			const [checkout, node, install, compile, upload] = job.steps;
			assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
			assert.deepStrictEqual(checkout.with, {
				'ref': '${{ github.event.pull_request.head.sha }}',
				'persist-credentials': false,
			});
			assert.strictEqual(node.with['node-version'], 'lts/*');
			assert.deepStrictEqual([install.run, compile.run], ['npm ci', 'npm run build']);
			assert.match(upload.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/);
			assert.strictEqual(upload.with.name, 'preview-app');
			assert.deepStrictEqual(upload.with.path.trim().split('\n'), [
				'.',
				'!.git/',
				'!**/node_modules/',
				'!**/.next/cache/',
				'!**/.env.local',
				'!**/.env.?*.local',
				'!**/.npmrc',
			]);
			assert.strictEqual(upload.with['include-hidden-files'], true);
			assert.strictEqual(
				YAML.parse(starterBuildWorkflow({ branch: 'main', nvmrc: true })).jobs.build.steps[1].with['node-version-file'],
				'.nvmrc'
			);
		});

		it('leaves out of its artifact the local env files a directory deploy leaves out (harper#5205 review)', async () => {
			const files = [
				'.env',
				'.env.local',
				'.envrc',
				'.envrc.local',
				'.env.production.local',
				'production.env',
				'apps/web/.env.production',
				'apps/web/.env.local',
				'apps/web/.env.staging.local',
				'apps/web/.envrc.local',
				'.env..local',
				'index.js',
			];
			for (const name of files) await writeFile(name, 'x');
			const { localEnvFiles } = await scanPackageDirectory(directory, { skip_local_env: true });
			const upload = YAML.parse(starterBuildWorkflow({ branch: 'main', nvmrc: false })).jobs.build.steps.at(-1);
			// @actions/glob, which upload-artifact uses, matches dot files with `**`.
			const excluded = upload.with.path
				.trim()
				.split('\n')
				.filter((line) => line.startsWith('!'))
				.map((line) => line.slice(1));
			const dropped = files.filter((name) =>
				excluded.some((pattern) => micromatch.isMatch(name, pattern, { dot: true }))
			);
			assert.deepStrictEqual(dropped.sort(), localEnvFiles.map((name) => name.split(path.sep).join('/')).sort());
			assert.ok(!dropped.includes('.envrc.local'));
		});

		it('writes the build workflow and the preview workflow that deploys what it uploads', async () => {
			await writeFile('.nvmrc', '24\n');
			await setup({ build: true });
			assert.strictEqual(await read(BUILD_WORKFLOW), starterBuildWorkflow({ branch: 'main', nvmrc: true }));
			assert.strictEqual(await read(WORKFLOW), starterPreviewWorkflow({ app: 'shop', branch: 'main', build: true }));
			const text = output.join('\n');
			assert.ok(
				text.indexOf(`Wrote .github/workflows/${PREVIEW_BUILD_WORKFLOW}`) <
					text.indexOf('Wrote .github/workflows/preview.yaml.')
			);
			assert.match(
				text,
				/Commit \.github\/workflows\/preview\.yaml and \.github\/workflows\/preview-build\.yaml to main: pull_request_target runs \.github\/workflows\/preview\.yaml from there/
			);
			assert.doesNotMatch(text, /is private/);
			assert.deepStrictEqual(await fs.readdir(path.join(directory, '.github', 'workflows')), [
				PREVIEW_BUILD_WORKFLOW,
				'preview.yaml',
			]);
		});

		it('refuses, changing nothing, when the build workflow is already there, unless it is the one setup writes', async () => {
			await writeFile(BUILD_WORKFLOW, 'name: mine\n');
			await assert.rejects(
				setup({ build: true }),
				/\.github\/workflows\/preview-build\.yaml is already there, and setup does not change a workflow that exists\..*Nothing was changed\./s
			);
			assert.strictEqual(enabled(), false);
			assert.strictEqual(await workflowPresent(), false);
			assert.strictEqual(await read(BUILD_WORKFLOW), 'name: mine\n');

			await writeFile(BUILD_WORKFLOW, starterBuildWorkflow({ branch: 'main', nvmrc: false }));
			await setup({ build: true });
			assert.strictEqual(await read(WORKFLOW), starterPreviewWorkflow({ app: 'shop', branch: 'main', build: true }));
			assert.doesNotMatch(output.join('\n'), /Wrote \.github\/workflows\/preview-build\.yaml/);
		});

		it('writes no preview workflow when the build workflow appears while setup runs', async () => {
			const stub = cliOperationsModule.cliOperations;
			cliOperationsModule.cliOperations = async (request, ...rest) => {
				if (request.operation === 'enable_previews') await writeFile(BUILD_WORKFLOW, 'name: theirs\n');
				return stub(request, ...rest);
			};
			await assert.rejects(setup({ build: true }), (error) => {
				assert.match(
					error.message,
					/preview-build\.yaml appeared while setup ran, so setup did not write it\. Run setup again to check it\./
				);
				assert.doesNotMatch(error.message, /npm ci|npm run build/);
				return true;
			});
			assert.strictEqual(await workflowPresent(), false);
			assert.strictEqual(await read(BUILD_WORKFLOW), 'name: theirs\n');
		});

		it('says build=true is needed for a prebuilt Next.js app, and does not pick it itself', async () => {
			await writeFile('config.yaml', prebuiltNext);
			await assert.rejects(
				setup(),
				/application config serves a prebuilt Next\.js app .*Pass build=true for a starter that builds each pull request.*Nothing was changed\./s
			);
			assert.strictEqual(enabled(), false);
			assert.strictEqual(await workflowPresent(), false);

			await setup({ build: false });
			assert.strictEqual(await read(WORKFLOW), starterPreviewWorkflow({ app: 'shop', branch: 'main' }));
			assert.strictEqual(await exists(BUILD_WORKFLOW), false);
			output.length = 0;
			await setup({ write_workflow: undefined });
			assert.match(
				output.join('\n'),
				/application config serves a prebuilt Next\.js app, and \.github\/workflows\/preview\.yaml deploys the PR's commit by reference/
			);

			await fs.rm(path.join(directory, WORKFLOW));
			await setup({ build: true });
			assert.strictEqual(await read(WORKFLOW), starterPreviewWorkflow({ app: 'shop', branch: 'main', build: true }));
		});

		it('reads a Next.js app that is not prebuilt, or another plugin, as needing nothing', async () => {
			for (const config of [
				"'@harperfast/nextjs':\n  package: '@harperfast/nextjs'\n",
				"next:\n  package: '@harperfast/nextjs@^2.5.0'\n  prebuilt: false\n",
				'other:\n  package: some-plugin\n  prebuilt: true\n',
				'not: [valid\n',
			]) {
				await writeFile('config.yaml', config);
				await fs.rm(path.join(directory, '.github'), { recursive: true, force: true });
				await setup();
				assert.strictEqual(await read(WORKFLOW), starterPreviewWorkflow({ app: 'shop', branch: 'main' }), config);
			}
			await writeFile('config.yaml', "next:\n  package: '@harperfast/nextjs@^2.5.0'\n  prebuilt: true\n");
			await fs.rm(path.join(directory, '.github'), { recursive: true, force: true });
			await assert.rejects(setup(), /serves a prebuilt Next\.js app/);
		});

		it('reads the config file the component loader would: harper-config.yaml, harperdb-config.yaml, then config.yaml', async () => {
			const plain = 'graphqlSchema:\n  files: schema.graphql\n';
			await writeFile('harperdb-config.yaml', prebuiltNext);
			await writeFile('config.yaml', plain);
			await assert.rejects(setup(), /serves a prebuilt Next\.js app/);
			await writeFile('harper-config.yaml', prebuiltNext);
			await writeFile('harperdb-config.yaml', plain);
			await assert.rejects(setup(), /serves a prebuilt Next\.js app/);
			await writeFile('harper-config.yaml', plain);
			await writeFile('harperdb-config.yaml', prebuiltNext);
			await writeFile('config.yaml', prebuiltNext);
			await setup();
			assert.strictEqual(await read(WORKFLOW), starterPreviewWorkflow({ app: 'shop', branch: 'main' }));
		});

		it('refuses build= values it cannot use before it changes anything', async () => {
			await assert.rejects(setup({ build: 'yes' }), /`build=` is `true` or `false`/);
			await assert.rejects(
				setup({ build: true, credential: true }),
				/`credential=true` lets the cluster fetch each PR's commit, and \.github\/workflows\/preview\.yaml deploys what \.github\/workflows\/preview-build\.yaml builds instead\. Leave credential= out\. Nothing was changed\./
			);
			await assert.rejects(
				setup({ build: true, workflow: '.github/workflows/preview-build.yaml' }),
				/setup writes the build workflow as preview-build\.yaml: name the preview workflow otherwise/
			);
			assert.strictEqual(enabled(), false);
			assert.strictEqual(await workflowPresent(), false);
		});

		it('notes that build=true changes nothing for a workflow that is already there, which still needs its credential', async () => {
			await writeFile(WORKFLOW, starterPreviewWorkflow({ app: 'shop', branch: 'main' }));
			await setup({ build: true, write_workflow: undefined });
			const text = output.join('\n');
			assert.match(
				text,
				/build=true changes only the starter setup writes, and \.github\/workflows\/preview\.yaml is already there\./
			);
			assert.ok(
				text.endsWith(
					"acme/shop is private, and .github/workflows/preview.yaml has the cluster fetch each PR's commit with no " +
						'credential, which it cannot do. Remove .github/workflows/preview.yaml and run setup again with ' +
						'write_workflow=true and credential=true, or build=true for a starter that deploys a build.'
				),
				text
			);
			assert.doesNotMatch(text, /can deploy previews/);
			assert.strictEqual(await exists(BUILD_WORKFLOW), false);
		});

		it('refuses credential=true by the starter in effect, not by build=', async () => {
			await writeFile(WORKFLOW, starterPreviewWorkflow({ app: 'shop', branch: 'main', build: true }));
			await writeFile(BUILD_WORKFLOW, starterBuildWorkflow({ branch: 'main', nvmrc: false }));
			await assert.rejects(
				setup({ write_workflow: undefined, credential: true }),
				/deploys what \.github\/workflows\/preview-build\.yaml builds instead\. Leave credential= out/
			);
			assert.strictEqual(enabled(), false);

			await writeFile(WORKFLOW, starterPreviewWorkflow({ app: 'shop', branch: 'main' }));
			prompts.password = async () => {
				throw new Error('cancelled');
			};
			await assert.rejects(setup({ write_workflow: undefined, build: true, credential: true }), /cancelled/);
			assert.strictEqual(enabled(), false);
		});

		it('withholds success when the build workflow beside the build starter it kept goes while setup runs', async () => {
			await writeFile(WORKFLOW, starterPreviewWorkflow({ app: 'shop', branch: 'main', build: true }));
			await writeFile(BUILD_WORKFLOW, starterBuildWorkflow({ branch: 'main', nvmrc: false }));
			const stub = cliOperationsModule.cliOperations;
			cliOperationsModule.cliOperations = async (request, ...rest) => {
				if (request.operation === 'enable_previews') {
					await fs.rm(path.join(directory, BUILD_WORKFLOW));
					await fs.mkdir(path.join(directory, BUILD_WORKFLOW));
				}
				return stub(request, ...rest);
			};
			await assert.rejects(
				setup({ write_workflow: undefined }),
				/preview-build\.yaml is not in this checkout, so every preview would wait for a build that never runs/
			);
			assert.doesNotMatch(output.join('\n'), /can deploy previews/);
		});

		it('ends with a reminder, not success, beside a build workflow that is not the one setup writes (harper#5205 review)', async () => {
			await writeFile(WORKFLOW, starterPreviewWorkflow({ app: 'shop', branch: 'main', build: true }));
			const reminder =
				'  .github/workflows/preview-build.yaml is not the one setup writes, and setup did not check it: make sure it ' +
				'runs on each pull request and uploads the application as preview-app, which previews deploy.';
			for (const content of [
				'name: mine\n',
				starterBuildWorkflow({ branch: 'main', nvmrc: false }).replace('npm run build', 'npm run build:preview'),
			]) {
				output.length = 0;
				await writeFile(BUILD_WORKFLOW, content);
				await setup({ write_workflow: undefined });
				const lines = output.join('\n').split('\n');
				assert.doesNotMatch(lines.join('\n'), /can deploy previews/);
				assert.strictEqual(lines.at(-1), reminder);
			}

			output.length = 0;
			await writeNpmApp(directory);
			await writeFile(BUILD_WORKFLOW, starterBuildWorkflow({ branch: 'main', nvmrc: true }));
			await setup({ write_workflow: undefined });
			let lines = output.join('\n').split('\n');
			assert.doesNotMatch(lines.join('\n'), /is not the one setup writes/);
			assert.strictEqual(
				lines.at(-1),
				'  .github/workflows/preview-build.yaml reads the Node.js version from .nvmrc, and this checkout has none: ' +
					'add one, or every preview fails at the build.'
			);

			output.length = 0;
			await writeFile('.nvmrc', '24\n');
			await setup({ write_workflow: undefined });
			lines = output.join('\n').split('\n');
			assert.match(lines.at(-1), /✓ acme\/shop can deploy previews of shop to /);
		});

		it('checks the build workflow that an edited preview workflow names (harper#5205 review)', async () => {
			const edited = `# ours\n${starterPreviewWorkflow({ app: 'shop', branch: 'main', build: true })}`;
			await writeFile(WORKFLOW, edited);
			await setup({ write_workflow: undefined });
			assert.strictEqual(
				output.join('\n').split('\n').at(-1),
				'  .github/workflows/preview.yaml deploys what .github/workflows/preview-build.yaml builds, and ' +
					'.github/workflows/preview-build.yaml is not in this checkout: add it, or change the build_workflow of ' +
					'.github/workflows/preview.yaml, or every preview waits for a build that never runs.'
			);

			output.length = 0;
			await writeFile(BUILD_WORKFLOW, 'name: mine\n');
			await setup({ write_workflow: undefined });
			assert.strictEqual(
				output.join('\n').split('\n').at(-1),
				'  .github/workflows/preview-build.yaml is not the one setup writes, and setup did not check it: make sure it ' +
					'runs on each pull request and uploads the application as the artifact .github/workflows/preview.yaml deploys.'
			);

			output.length = 0;
			await writeFile(
				WORKFLOW,
				edited.replace('build_workflow: preview-build.yaml', 'build_workflow: ${{ vars.BUILD }}')
			);
			await setup({ write_workflow: undefined });
			const text = output.join('\n');
			assert.doesNotMatch(text, /can deploy previews/);
			assert.match(text, /Setup could not tell which build workflow \.github\/workflows\/preview\.yaml deploys/);

			output.length = 0;
			await writeNpmApp(directory);
			await writeFile(BUILD_WORKFLOW, starterBuildWorkflow({ branch: 'main', nvmrc: false }));
			await writeFile(
				WORKFLOW,
				edited.replace(
					'build_workflow: preview-build.yaml',
					'build_workflow: preview-build.yaml\n          build_artifact: other-app'
				)
			);
			await setup({ write_workflow: undefined });
			assert.strictEqual(
				output.join('\n').split('\n').at(-1),
				'  .github/workflows/preview.yaml deploys the artifact other-app, and .github/workflows/preview-build.yaml ' +
					'uploads preview-app: make them match, or every preview waits for an artifact that never comes.'
			);

			output.length = 0;
			await writeFile(
				WORKFLOW,
				edited.replace(
					'build_workflow: preview-build.yaml',
					'BUILD_WORKFLOW: preview-build.yaml\n          Build_Artifact: other-app'
				)
			);
			await setup({ write_workflow: undefined });
			assert.match(output.join('\n').split('\n').at(-1), /deploys the artifact other-app/);

			output.length = 0;
			await fs.rm(path.join(directory, 'package-lock.json'));
			await setup({ write_workflow: undefined });
			const both = output.join('\n');
			assert.match(both, /deploys the artifact other-app/);
			assert.match(both, /installs with npm ci, and this checkout has no package-lock\.json/);
			await writeNpmApp(directory);

			output.length = 0;
			await writeFile(WORKFLOW, edited);
			await setup({ write_workflow: undefined });
			assert.match(
				output.join('\n').split('\n').at(-1),
				/setup could not check that the cluster holds a credential to fetch each PR's commit with, if \.github\/workflows\/preview\.yaml has the cluster fetch them/
			);

			output.length = 0;
			await setup({ write_workflow: undefined, credential: false });
			assert.match(output.join('\n').split('\n').at(-1), /✓ acme\/shop can deploy previews of shop to /);

			output.length = 0;
			await fs.writeFile(
				path.join(directory, 'bin', 'gh'),
				`#!/bin/sh\ncase "$*" in\n  auth*) exit 1 ;;\n  *actions/variables*) ${settableVariable} ;;\n` +
					`  *contents/.github/workflows/preview-build.yaml*) ${absentVariable} ;;\n` +
					`  *contents/*) ${committedCopy} ;;\n  *) echo '${repository}' ;;\nesac\n`,
				{ mode: 0o755 }
			);
			await setup({ write_workflow: undefined, credential: false });
			assert.strictEqual(
				output.join('\n').split('\n').at(-1),
				'  .github/workflows/preview-build.yaml is not on main yet: commit it there, or pull requests opened from main ' +
					'have no build to deploy.'
			);

			output.length = 0;
			await writeGh(settableVariable);
			await writeFile(
				WORKFLOW,
				edited.replaceAll(
					'        uses: HarperFast/deploy-action@',
					'        if: ${{ (FALSE) }}\n        uses: HarperFast/deploy-action@'
				)
			);
			await setup({ write_workflow: undefined });
			const inactive = output.join('\n');
			assert.match(
				inactive,
				/setup could not check that the cluster holds a credential to fetch each PR's commit with/
			);
			assert.doesNotMatch(inactive, /preview-build\.yaml|can deploy previews/);
		});

		it('keeps ending with what to change when it runs again over the build pair it wrote (harper#5205 review)', async () => {
			await writeFile('package.json', JSON.stringify({ scripts: { build: 'next build' } }));
			await writeFile('pnpm-lock.yaml', '');
			await setup({ build: true });
			for (const extra of [{ write_workflow: undefined }, { write_workflow: undefined, build: true }]) {
				output.length = 0;
				await setup(extra);
				const text = output.join('\n');
				assert.match(text, /\(it has pnpm-lock\.yaml\): change its install step/, JSON.stringify(extra));
				assert.doesNotMatch(text, /can deploy previews/, JSON.stringify(extra));
			}
			await writeFile('package.json', '{ not json');
			output.length = 0;
			await setup({ write_workflow: undefined });
			assert.match(output.join('\n'), /package\.json has no build script/);
		});

		it('ends with what to change when the checkout does not install with npm ci or build with npm run build (harper#5205 review)', async () => {
			const withBuild = JSON.stringify({ scripts: { build: 'next build' } });
			const cases = [
				[
					{ 'package.json': withBuild, 'pnpm-lock.yaml': '' },
					/no package-lock\.json or npm-shrinkwrap\.json for it to install from \(it has pnpm-lock\.yaml\)/,
				],
				[{ 'package.json': withBuild, 'yarn.lock': '', 'bun.lock': '' }, /\(it has yarn\.lock, bun\.lock\)/],
				[{ 'package.json': withBuild }, /no package-lock\.json or npm-shrinkwrap\.json for it to install from: change/],
				[
					{ 'package.json': '{}', 'package-lock.json': '{}' },
					/runs npm run build, and package\.json has no build script/,
				],
				[{ 'package-lock.json': '{}' }, /runs npm run build, and package\.json has no build script/],
			];
			for (const [files, expected] of cases) {
				for (const name of ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock']) {
					await fs.rm(path.join(directory, name), { force: true });
				}
				await fs.rm(path.join(directory, '.github'), { recursive: true, force: true });
				for (const [name, content] of Object.entries(files)) await writeFile(name, content);
				output.length = 0;
				await setup({ build: true });
				const text = output.join('\n');
				assert.strictEqual(await read(BUILD_WORKFLOW), starterBuildWorkflow({ branch: 'main', nvmrc: false }));
				assert.match(text, expected, JSON.stringify(files));
				assert.doesNotMatch(text, /can deploy previews/, JSON.stringify(files));
				assert.match(
					text.split('\n').at(-1),
					/^ {2}Commit \.github\/workflows\/preview\.yaml and \.github\/workflows\/preview-build\.yaml to main/
				);
			}

			await fs.rm(path.join(directory, '.github'), { recursive: true, force: true });
			await writeNpmApp(directory);
			output.length = 0;
			await setup({ build: true });
			assert.doesNotMatch(output.join('\n'), /npm ci|npm run build/);
			assert.match(output.join('\n'), /✓ acme\/shop can deploy previews of shop to /);
		});

		it('withholds success while the build starter it finds has no build workflow beside it', async () => {
			await writeFile(WORKFLOW, starterPreviewWorkflow({ app: 'shop', branch: 'main', build: true }));
			await assert.rejects(
				setup({ write_workflow: undefined }),
				/\.github\/workflows\/preview\.yaml deploys what \.github\/workflows\/preview-build\.yaml builds, and \.github\/workflows\/preview-build\.yaml is not in this checkout/
			);
			assert.doesNotMatch(output.join('\n'), /can deploy previews|is private/);

			output.length = 0;
			await writeNpmApp(directory);
			await writeFile(BUILD_WORKFLOW, starterBuildWorkflow({ branch: 'main', nvmrc: false }));
			await setup({ write_workflow: undefined });
			assert.match(output.join('\n'), /can deploy previews/);
			assert.doesNotMatch(output.join('\n'), /is private/);
		});

		it('writes no preview workflow when the build workflow it kept changes while setup runs', async () => {
			await writeFile(BUILD_WORKFLOW, starterBuildWorkflow({ branch: 'main', nvmrc: false }));
			const stub = cliOperationsModule.cliOperations;
			cliOperationsModule.cliOperations = async (request, ...rest) => {
				if (request.operation === 'enable_previews') await fs.rm(path.join(directory, BUILD_WORKFLOW));
				return stub(request, ...rest);
			};
			await assert.rejects(
				setup({ build: true }),
				/preview-build\.yaml changed while setup ran, so setup did not write \.github\/workflows\/preview\.yaml\. Run setup again to check it\./
			);
			assert.strictEqual(await workflowPresent(), false);
		});
	});

	describe('the pull_request_target event policy GitHub requires of a public repository', () => {
		const POLICY_NAME = 'Allow Harper previews (preview.yaml)';
		let output;
		let savedTTY;
		let savedInput;
		const printed = () => output.join('\n');
		const file = (name) => path.join(directory, name);
		const ghCalls = async () =>
			(await fs.readFile(file('gh.log'), 'utf8').catch(() => '')).split('\n').filter((line) => line.length > 0);
		const policyCalls = async () => (await ghCalls()).filter((call) => call.includes('actions/policies'));
		const posted = async () => JSON.parse(await fs.readFile(file('posted.json'), 'utf8'));
		const wasPosted = () =>
			fs.stat(file('posted.json')).then(
				() => true,
				() => false
			);
		const publicRepository = (permissions = { push: true, admin: true }) => ({
			...JSON.parse(repository),
			private: false,
			visibility: 'public',
			permissions,
		});
		const policyList = (policies, total = policies.length) => ({ total_count: total, policies });
		const policy = (overrides = {}) => ({
			id: 1,
			name: 'Previews',
			source_type: 'Repository',
			source: 'acme/shop',
			enforcement: 'active',
			conditions: { workflow_path: { include: ['.github/workflows/preview.yaml'], exclude: [] } },
			rules: [{ type: 'restrict_action_events', parameters: { allowed_events: ['pull_request_target'] } }],
			...overrides,
		});
		const notFound = 'echo "gh: Not Found (HTTP 404)" >&2; exit 1';
		const forbidden = 'echo "gh: Must have admin rights to Repository. (HTTP 403)" >&2; exit 1';
		// GitHub lists summaries; each policy's conditions and rules come from its own URL, at the scope that owns it.
		const summaryOf = (entry) => {
			const scope =
				entry.source_type === 'Organization'
					? `orgs/${entry.source}`
					: entry.source_type === 'Enterprise'
						? `enterprises/${entry.source}`
						: 'repos/acme/shop';
			return {
				id: entry.id,
				name: entry.name,
				source_type: entry.source_type,
				source: entry.source,
				_links: { self: { href: `https://api.github.com/${scope}/actions/policies/${entry.id}` } },
			};
		};
		const writeAnswer = async (name, value) => {
			if (Array.isArray(value?.policies)) {
				for (const entry of value.policies) {
					if (!entry.hidden) await fs.writeFile(file(`detail-${entry.id}.answer`), JSON.stringify(entry));
				}
				value = { ...value, policies: value.policies.map(summaryOf) };
			}
			await fs.writeFile(file(`${name}.answer`), typeof value === 'string' ? value : JSON.stringify(value));
		};
		async function fakeGh({
			repositoryAnswer = publicRepository(),
			list = policyList([]),
			page2,
			contents,
			create = 'echo \'{"id":7}\'',
			variable = absentVariable,
			variableCreate = 'exit 0',
		} = {}) {
			const answers = { repository: repositoryAnswer, list, page2, contents };
			for (const [name, value] of Object.entries(answers)) {
				if (value === undefined || value.script) continue;
				await writeAnswer(name, value);
			}
			const answer = (name, fallback) =>
				answers[name] === undefined ? fallback : (answers[name].script ?? `cat '${file(`${name}.answer`)}'`);
			await fs.writeFile(
				path.join(directory, 'bin', 'gh'),
				`#!/bin/sh\nprintf '%s\\n' "$*" >> '${file('gh.log')}'\ncase "$*" in\n` +
					'  auth*) exit 1 ;;\n' +
					`  *POST*actions/policies*) cat > '${file('posted.json')}'; ${create} ;;\n` +
					`  *actions/policies*page=2*) ${answer('page2', notFound)} ;;\n` +
					`  *actions/policies/[0-9]*) for a; do last=$a; done; id=\${last##*/}; ` +
					`if [ -f '${file('detail-')}'"$id".answer ]; then cat '${file('detail-')}'"$id".answer; else ${notFound}; fi ;;\n` +
					`  *actions/policies*) ${answer('list', notFound)} ;;\n` +
					`  *contents/*) ${answer('contents', notFound)} ;;\n` +
					`  *POST*) ${variableCreate} ;;\n` +
					`  *actions/variables*) ${variable} ;;\n` +
					`  *) ${answer('repository', notFound)} ;;\n` +
					'esac\n',
				{ mode: 0o755 }
			);
		}
		const setInteractive = (value) =>
			Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true, writable: true });
		const dispatchWorkflow = () =>
			starterPreviewWorkflow({ app: 'shop', branch: 'main' }).replace('\non:\n', '\non:\n  workflow_dispatch:\n');
		// What v5.4.3 wrote for app=shop, kept literal so that a later template change cannot move both sides.
		const V5_4_3_STARTER = [
			'# Written by `harper preview setup`.',
			'# From December 2, 2026, in a public repository, pull_request_target runs only if an Actions event policy targeting this repository and this file allows it. https://docs.github.com/actions/how-tos/administer/control-workflow-execution',
			'name: Preview',
			'on:',
			'  pull_request_target:',
			'    types: [opened, reopened, synchronize, closed]',
			'    branches: ["main"]',
			'permissions: {}',
			'jobs:',
			'  deploy:',
			"    if: vars.HARPER_PREVIEW_TARGET != '' && github.event.action != 'closed' && github.event.pull_request.head.repo.full_name == github.repository",
			'    runs-on: ubuntu-latest',
			'    environment: preview',
			'    permissions:',
			'      id-token: write',
			'      pull-requests: write',
			'      deployments: write',
			'    concurrency:',
			'      group: harper-preview-${{ github.event.pull_request.number }}',
			'    steps:',
			'      - name: Deploy the preview',
			'        uses: HarperFast/deploy-action@a4a8af4e47add946657310b546f9e483d44b5cc5 # v1.0.1',
			'        with:',
			'          target: ${{ vars.HARPER_PREVIEW_TARGET }}',
			'          app: "shop"',
			'          preview: true',
			'  cleanup:',
			"    if: vars.HARPER_PREVIEW_TARGET != '' && github.event.action == 'closed' && github.event.pull_request.head.repo.full_name == github.repository",
			'    runs-on: ubuntu-latest',
			'    environment: preview-cleanup',
			'    permissions:',
			'      id-token: write',
			'      pull-requests: write',
			'      deployments: write',
			'    steps:',
			'      - name: Remove the preview',
			'        uses: HarperFast/deploy-action@a4a8af4e47add946657310b546f9e483d44b5cc5 # v1.0.1',
			'        with:',
			'          target: ${{ vars.HARPER_PREVIEW_TARGET }}',
			'          app: "shop"',
			'          preview: true',
			'',
		].join('\n');
		const earlierStarter = ({ credential = false } = {}) =>
			credential
				? V5_4_3_STARTER.replace('          preview: true\n', '          preview: true\n          credential: true\n')
				: V5_4_3_STARTER;
		const writeCheckoutWorkflow = async (content) => {
			await fs.mkdir(path.dirname(path.join(directory, WORKFLOW)), { recursive: true });
			await fs.writeFile(path.join(directory, WORKFLOW), content);
		};

		beforeEach(async () => {
			output = [];
			console.log = (...parts) => output.push(stripVTControlCharacters(parts.join(' ')));
			savedTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
			savedInput = prompts.input;
			setInteractive(false);
			await fakeGh();
		});

		afterEach(() => {
			prompts.input = savedInput;
			if (savedTTY) Object.defineProperty(process.stdin, 'isTTY', savedTTY);
			else delete process.stdin.isTTY;
		});

		it('creates one for the starter workflow, allowing pull_request_target, once the cluster part is done', async () => {
			await setup({ actions_policy: true });
			assert.deepStrictEqual(await posted(), {
				name: POLICY_NAME,
				enforcement: 'active',
				conditions: { workflow_path: { include: ['.github/workflows/preview.yaml'], exclude: [] } },
				rules: [{ type: 'restrict_action_events', parameters: { allowed_events: ['pull_request_target'] } }],
			});
			const create = (await policyCalls()).find((call) => call.includes('POST'));
			assert.match(
				create,
				/--hostname github\.com .*X-GitHub-Api-Version: 2026-03-10 .*repos\/acme\/shop\/actions\/policies/
			);
			const text = printed();
			assert.match(
				text,
				/✓ Created the Actions event policy "Allow Harper previews \(preview\.yaml\)" on acme\/shop: only pull_request_target can start \.github\/workflows\/preview\.yaml\./
			);
			assert.match(
				text,
				/Another Active policy, here or in an organization or enterprise, can still block it: Policy insights/
			);
			assert.ok(text.indexOf('set up for previews of shop') < text.indexOf('Created the Actions event policy'));
			assert.ok(text.indexOf('Set the HARPER_PREVIEW_TARGET') < text.indexOf('Created the Actions event policy'));
			assert.ok(
				text.indexOf('Created the Actions event policy') <
					text.indexOf(`✓ acme/shop can deploy previews of shop to ${TARGET}.`)
			);
			assert.doesNotMatch(text, /once an Actions event policy allows/);
			assert.ok(
				text.endsWith('Commit .github/workflows/preview.yaml to main: pull_request_target runs it from there.'),
				text
			);
			assert.deepStrictEqual(await fs.readdir(path.dirname(path.join(directory, WORKFLOW))), ['preview.yaml']);
		});

		it('creates one for the starter that deploys a build, with or without build=true', async () => {
			await writeNpmApp(directory);
			await setup({ build: true, actions_policy: true });
			assert.deepStrictEqual((await posted()).conditions.workflow_path.include, ['.github/workflows/preview.yaml']);
			assert.deepStrictEqual((await posted()).rules[0].parameters.allowed_events, ['pull_request_target']);
			assert.match(printed(), /✓ acme\/shop can deploy previews of shop to /);

			await fs.rm(file('posted.json'));
			await fs.rm(path.join(directory, '.github'), { recursive: true });
			await writeCheckoutWorkflow(starterPreviewWorkflow({ app: 'shop', branch: 'main', build: true }));
			await fs.writeFile(
				path.join(directory, '.github', 'workflows', PREVIEW_BUILD_WORKFLOW),
				starterBuildWorkflow({ branch: 'main', nvmrc: false })
			);
			await setup({ write_workflow: undefined, actions_policy: true });
			assert.ok(await wasPosted());
		});

		it('still takes a starter an earlier release wrote, pinned to an earlier deploy-action, as its own', async () => {
			for (const credential of [false, true]) {
				await fs.rm(file('posted.json'), { force: true });
				await writeCheckoutWorkflow(earlierStarter({ credential }));
				await fakeGh({ contents: earlierStarter({ credential }) });
				await setup({ write_workflow: undefined, actions_policy: true });
				assert.ok(await wasPosted(), printed());
				assert.doesNotMatch(printed(), /only for the starter workflow it writes/);
				assert.match(printed(), /✓ acme\/shop can deploy previews of shop to /);
			}
		});

		it('creates none for a workflow other than its starter, and prints only the steps', async () => {
			await writeCheckoutWorkflow(dispatchWorkflow());
			await fakeGh({ contents: dispatchWorkflow() });
			await setup({ write_workflow: undefined, actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.match(
				printed(),
				/Setup creates one only for the starter workflow it writes, since the policy lets every job in \.github\/workflows\/preview\.yaml run on pull_request_target\./
			);
			assert.doesNotMatch(printed(), /printf/);
			assert.ok((await policyCalls()).every((call) => !call.includes('POST')));
			assert.strictEqual(enabled(), true);
		});

		it('ends with the policy reminder, not a success line, for a workflow other than its starter (harper#4711)', async () => {
			await writeCheckoutWorkflow(dispatchWorkflow());
			await fakeGh({ contents: dispatchWorkflow() });
			await setup({ write_workflow: undefined, actions_policy: true });
			const text = printed();
			assert.match(text, /✓ The cluster is set up for previews of shop from acme\/shop\./);
			assert.match(text, /✓ Set the HARPER_PREVIEW_TARGET variable on acme\/shop/);
			assert.doesNotMatch(text, /can deploy previews/);
			assert.ok(
				text.endsWith(
					'Previews start once an Actions event policy allows pull_request_target for .github/workflows/preview.yaml, ' +
						'as above: GitHub blocks its runs until then.'
				),
				text
			);
		});

		it('shows no success line when setting the variable fails (harper#4711)', async () => {
			await fakeGh({
				repositoryAnswer: { ...publicRepository(), private: true, visibility: 'private' },
				variableCreate: 'echo "gh: HTTP 403" >&2; exit 1',
			});
			await assert.rejects(setup(), (error) => {
				assert.match(error.message, /repository variable was not set/);
				assert.doesNotMatch(error.message, /Actions event policy/);
				return true;
			});
			assert.match(printed(), /✓ The cluster is set up for previews of shop from acme\/shop\./);
			assert.doesNotMatch(printed(), /can deploy previews|Commit \.github/);
		});

		it('ends with the success line, then the commit step, once every step is done', async () => {
			await fakeGh({ repositoryAnswer: { ...publicRepository(), private: true, visibility: 'private' } });
			await setup({ credential: false });
			const lines = printed().split('\n');
			assert.deepStrictEqual(lines.slice(-2), [
				`✓ acme/shop can deploy previews of shop to ${TARGET}.`,
				'  Commit .github/workflows/preview.yaml to main: pull_request_target runs it from there.',
			]);
		});

		it('ends with the credential reminder, not a success line, for a private repository it was not given a credential for', async () => {
			await fakeGh({ repositoryAnswer: { ...publicRepository(), private: true, visibility: 'private' } });
			await setup();
			const text = printed();
			assert.ok(
				text.endsWith(
					"acme/shop is private, and .github/workflows/preview.yaml has the cluster fetch each PR's commit with no " +
						'credential, which it cannot do. Remove .github/workflows/preview.yaml and run setup again with ' +
						'write_workflow=true and credential=true, or build=true for a starter that deploys a build.'
				),
				text
			);
			assert.doesNotMatch(text, /can deploy previews|Commit \.github|until a credential is set up/);
		});

		it('ends with the credential reminder for a private repository that kept a starter an earlier release wrote', async () => {
			await writeCheckoutWorkflow(earlierStarter());
			await fakeGh({ repositoryAnswer: { ...publicRepository(), private: true, visibility: 'private' } });
			await setup({ write_workflow: undefined });
			const text = printed();
			assert.match(
				text.split('\n').at(-1),
				/acme\/shop is private, and \.github\/workflows\/preview\.yaml has the cluster fetch/
			);
			assert.doesNotMatch(text, /can deploy previews/);
		});

		it('ends with the credential reminder when the credential prompt is declined', async () => {
			await fakeGh({ repositoryAnswer: { ...publicRepository(), private: true, visibility: 'private' } });
			setInteractive(true);
			const savedConfirm = prompts.confirm;
			prompts.confirm = async () => false;
			try {
				await setup();
			} finally {
				prompts.confirm = savedConfirm;
			}
			assert.match(
				printed(),
				/has the cluster fetch each PR's commit with no credential, which it cannot do\. Remove .*credential=true, or build=true for a starter that deploys a build\.$/
			);
			assert.doesNotMatch(printed(), /can deploy previews/);
		});

		it('names no file to remove when the starter it meant to write was not written', async () => {
			await fakeGh({ repositoryAnswer: { ...publicRepository(), private: true, visibility: 'private' } });
			const stub = cliOperationsModule.cliOperations;
			cliOperationsModule.cliOperations = async (request, ...rest) => {
				if (request.operation === 'enable_previews') await writeCheckoutWorkflow('someone else wrote this\n');
				return stub(request, ...rest);
			};
			await assert.rejects(setup(), (error) => {
				assert.match(error.message, /preview\.yaml appeared while setup ran, so setup did not write it/);
				assert.doesNotMatch(error.message, /Remove \.github/);
				return true;
			});
		});

		it('repeats the policy step in the error when a later step fails too', async () => {
			await writeCheckoutWorkflow(dispatchWorkflow());
			await fakeGh({ contents: dispatchWorkflow(), variableCreate: 'echo "gh: HTTP 403" >&2; exit 1' });
			await assert.rejects(
				setup({ write_workflow: undefined, actions_policy: true }),
				/repository variable was not set[\s\S]*\nPreviews start once an Actions event policy allows pull_request_target for \.github\/workflows\/preview\.yaml, as above/
			);
			assert.doesNotMatch(printed(), /can deploy previews/);
		});

		it('keeps the step to commit the starter in place of the copy on the default branch when a later step fails (harper#5205 review)', async () => {
			await fakeGh({ contents: dispatchWorkflow(), variableCreate: 'echo "gh: HTTP 403" >&2; exit 1' });
			await assert.rejects(
				setup({ actions_policy: true }),
				/repository variable was not set[\s\S]*\nCommit \.github\/workflows\/preview\.yaml to main in place of the copy there, then run setup again to create its Actions event policy\.$/
			);
		});

		it('creates none when the default branch has another copy of the workflow than its starter', async () => {
			await fakeGh({ contents: dispatchWorkflow() });
			await setup({ actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.match(
				printed(),
				/preview\.yaml on main is not the starter it writes\. Either commit the starter there in its place and run setup again, or check every job of the copy there and create the policy yourself\./
			);
			assert.ok((await ghCalls()).some((call) => /contents\/\.github\/workflows\/preview\.yaml\?ref=main/.test(call)));
			assert.match(
				printed(),
				/Commit \.github\/workflows\/preview\.yaml to main in place of the copy there, then run setup again to create its Actions event policy\./
			);
			assert.doesNotMatch(printed(), /once an Actions event policy allows|can deploy previews/);
		});

		it('names both starter files when the default branch has another copy and setup wrote the build pair', async () => {
			await fakeGh({ contents: dispatchWorkflow() });
			await setup({ build: true, actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.ok(
				printed().endsWith(
					'Commit .github/workflows/preview-build.yaml to main, and .github/workflows/preview.yaml in place of the ' +
						'copy there, then run setup again to create its Actions event policy.'
				),
				printed()
			);
			assert.doesNotMatch(printed(), /can deploy previews/);
		});

		it('names only the preview workflow when build=true leaves the starter in the checkout as it is', async () => {
			await writeCheckoutWorkflow(starterPreviewWorkflow({ app: 'shop', branch: 'main' }));
			await fakeGh({ contents: dispatchWorkflow() });
			await setup({ build: true, write_workflow: undefined, actions_policy: true });
			assert.ok(
				printed().endsWith(
					'Commit .github/workflows/preview.yaml to main in place of the copy there, then run setup again to create its Actions event policy.'
				),
				printed()
			);
		});

		it('creates one for a starter written with credential=true when this run passes none', async () => {
			const starter = starterPreviewWorkflow({ app: 'shop', branch: 'main', credential: true });
			await writeCheckoutWorkflow(starter);
			await setup({ write_workflow: undefined, actions_policy: true });
			assert.ok(await wasPosted());
			assert.strictEqual(
				printed().split('\n').at(-1),
				'  .github/workflows/preview.yaml is not on main yet: commit it there, since pull_request_target runs that copy.'
			);

			output.length = 0;
			await fakeGh({ contents: starter });
			await setup({ write_workflow: undefined, actions_policy: true });
			assert.match(printed(), /✓ acme\/shop can deploy previews of shop to /);
		});

		it('creates none for the build starter whose build workflow is gone', async () => {
			await writeCheckoutWorkflow(starterPreviewWorkflow({ app: 'shop', branch: 'main', build: true }));
			await assert.rejects(
				setup({ write_workflow: undefined, actions_policy: true }),
				/The Actions event policy was not created, since \.github\/workflows\/preview\.yaml cannot deploy without \.github\/workflows\/preview-build\.yaml\./
			);
			assert.strictEqual(await wasPosted(), false);
		});

		it('creates none when the default branch copy changed while setup ran', async () => {
			const changed = file('changed.answer');
			await fs.writeFile(changed, dispatchWorkflow());
			const marker = file('enabled.marker');
			await fakeGh({ contents: { script: `if [ -f '${marker}' ]; then cat '${changed}'; else ${notFound}; fi` } });
			const stub = cliOperationsModule.cliOperations;
			cliOperationsModule.cliOperations = async (request, ...rest) => {
				if (request.operation === 'enable_previews') await fs.writeFile(marker, '');
				return stub(request, ...rest);
			};
			await setup({ actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.match(
				printed(),
				/Setup created none: \.github\/workflows\/preview\.yaml on main changed while setup ran\. Run setup again\./
			);
			assert.doesNotMatch(printed(), /printf/);
		});

		it("creates none when the repository's default branch changed, or cannot be read again, while setup ran", async () => {
			const marker = file('enabled.marker');
			await writeAnswer('before', publicRepository());
			await writeAnswer('moved', { ...publicRepository(), default_branch: 'release' });
			const stub = cliOperationsModule.cliOperations;
			cliOperationsModule.cliOperations = async (request, ...rest) => {
				if (request.operation === 'enable_previews') await fs.writeFile(marker, '');
				return stub(request, ...rest);
			};
			const answers = {
				[`cat '${file('moved.answer')}'`]:
					/Setup created none: acme\/shop's default branch changed from main to release while setup ran, and the trust policies pin main\. Run harper preview teardown, then setup again\./,
				[forbidden]:
					/Setup created none: it could not read acme\/shop's default branch again \(gh: Must have admin rights to Repository\. \(HTTP 403\)\)\. Run setup again\./,
			};
			for (const [after, reported] of Object.entries(answers)) {
				output.length = 0;
				await fs.rm(marker, { force: true });
				await fs.rm(path.join(directory, WORKFLOW), { force: true });
				await fakeGh({
					repositoryAnswer: {
						script: `if [ -f '${marker}' ]; then ${after}; else cat '${file('before.answer')}'; fi`,
					},
				});
				await setup({ actions_policy: true });
				assert.ok(await fs.stat(marker), 'reached enable_previews');
				assert.strictEqual(await wasPosted(), false);
				assert.match(printed(), reported);
				assert.doesNotMatch(printed(), /printf/);
				assert.ok(
					(await ghCalls()).every((call) => !call.includes('contents/.github/workflows/preview.yaml?ref=release'))
				);
			}
		});

		it('changes nothing when an Active policy already allows the event', async () => {
			await fakeGh({ list: policyList([policy({ name: 'Allow Harper previews' })]) });
			await setup({ actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.match(
				printed(),
				/✓ The Actions event policy "Allow Harper previews" on acme\/shop already allows pull_request_target for \.github\/workflows\/preview\.yaml\./
			);
			assert.ok((await policyCalls()).some((call) => call.endsWith('repos/acme/shop/actions/policies/1')));
			assert.doesNotMatch(printed(), /once an Actions event policy allows/);
		});

		it('leaves a disabled policy for the file, or one that leaves the event out, as it is and says what to change', async () => {
			await fakeGh({ list: policyList([policy({ enforcement: 'disabled' })]) });
			await setup({ actions_policy: true });
			assert.match(
				printed(),
				/Setup created no policy:\n {2}- Policy "Previews" targets \.github\/workflows\/preview\.yaml but is disabled, so it allows nothing\. Make it Active with pull_request_target among its allowed events, or delete it and run setup again\./
			);

			output.length = 0;
			await fs.rm(path.join(directory, WORKFLOW));
			const allWorkflows = { workflow_path: { include: [], exclude: [] } };
			const pushOnly = [{ type: 'restrict_action_events', parameters: { allowed_events: ['push'] } }];
			await fakeGh({ list: policyList([policy({ conditions: allWorkflows, rules: pushOnly })]) });
			await setup({ actions_policy: true });
			assert.match(
				printed(),
				/Policy "Previews" is Active for \.github\/workflows\/preview\.yaml and its Restrict events leaves out pull_request_target: add pull_request_target to its allowed events, or exclude \.github\/workflows\/preview\.yaml from it\./
			);
			assert.strictEqual(await wasPosted(), false);
			assert.ok((await policyCalls()).every((call) => !/POST|PUT|PATCH|DELETE/.test(call)));
		});

		it("names an organization policy that blocks the event, through a pattern, and leaves it to the organization's owner", async () => {
			const organization = policy({
				source_type: 'Organization',
				source: 'acme',
				conditions: { workflow_path: { include: ['**/preview.yaml'], exclude: [] } },
				rules: [{ type: 'restrict_action_events', parameters: { allowed_events: ['push'] } }],
			});
			await fakeGh({ list: policyList([organization]) });
			await setup({ actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.ok((await policyCalls()).some((call) => call.endsWith('orgs/acme/actions/policies/1')));
			assert.match(
				printed(),
				/The organization policy "Previews" \(acme\) is Active for \.github\/workflows\/preview\.yaml, through a pattern, and its Restrict events leaves out pull_request_target: its owner has to allow pull_request_target for acme\/shop and \.github\/workflows\/preview\.yaml\./
			);
		});

		it('reads every page of policies before it decides, even after a short page', async () => {
			const unrelated = Array.from({ length: 30 }, (_, index) =>
				policy({
					id: index + 2,
					conditions: { workflow_path: { include: [`.github/workflows/other-${index}.yaml`], exclude: [] } },
				})
			);
			const blocking = policy({
				rules: [{ type: 'restrict_action_events', parameters: { allowed_events: ['push'] } }],
			});
			await fakeGh({ list: policyList(unrelated, 31), page2: policyList([blocking], 31) });
			await setup({ actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.match(printed(), /leaves out pull_request_target: add pull_request_target to its allowed events\./);
		});

		it('creates none when an Active policy that covers the file comes without its rules', async () => {
			const { rules, ...withoutRules } = policy({ name: 'Mystery' });
			assert.ok(rules);
			await fakeGh({ list: policyList([withoutRules]) });
			await setup({ actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.match(printed(), /Setup created none: GitHub did not show the rules of policy "Mystery"\./);
		});

		it("creates none, and prints no command, when GitHub will not show a policy's details", async () => {
			await fakeGh({
				list: policyList([policy({ source_type: 'Organization', source: 'acme', name: 'Org rules', hidden: true })]),
			});
			await setup({ actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.match(
				printed(),
				/Setup could not read its Actions policies \(GitHub did not show the details of organization policy "Org rules" \(acme\) \(gh: Not Found \(HTTP 404\)\)\), so it created none\./
			);
			assert.doesNotMatch(printed(), /printf/);
		});

		it('falls back to the steps, and the command once it read every policy, when GitHub refuses, without failing setup', async () => {
			await fakeGh({ list: { script: forbidden } });
			await setup({ actions_policy: true });
			let text = printed();
			assert.match(
				text,
				/acme\/shop is public: .*Setup could not read its Actions policies \(gh: Must have admin rights to Repository\. \(HTTP 403\), which GitHub answers to an account that is not an admin of the repository\), so it created none\./
			);
			assert.match(text, /make sure an Active policy targets only \.github\/workflows\/preview\.yaml/);
			assert.ok(text.includes(ACTIONS_POLICY_DOCS));
			assert.doesNotMatch(text, /printf/);
			assert.match(text, /Set the HARPER_PREVIEW_TARGET variable on acme\/shop/);

			output.length = 0;
			await fs.rm(path.join(directory, WORKFLOW));
			await fakeGh({ create: forbidden });
			await setup({ actions_policy: true });
			text = printed();
			assert.ok(await wasPosted());
			assert.match(text, /Setup could not create the policy \(gh: Must have admin rights to Repository\. \(HTTP 403\)/);
			assert.ok(
				text.includes(
					`Or, as an admin of acme/shop:\n  printf '%s' '${JSON.stringify({
						name: POLICY_NAME,
						enforcement: 'active',
						conditions: { workflow_path: { include: ['.github/workflows/preview.yaml'], exclude: [] } },
						rules: [{ type: 'restrict_action_events', parameters: { allowed_events: ['pull_request_target'] } }],
					})}' | gh api --hostname github.com --method POST -H 'X-GitHub-Api-Version: 2026-03-10' repos/acme/shop/actions/policies --input -`
				)
			);
			assert.match(text, /Set the HARPER_PREVIEW_TARGET variable on acme\/shop/);
			assert.match(
				text,
				/Commit \.github\/workflows\/preview\.yaml once an Actions event policy allows pull_request_target for it, as above: GitHub blocks its runs until then\./
			);
		});

		it('reports a policy a failed request created rather than asking for another', async () => {
			const allowing = file('allowing.answer');
			await fakeGh({ create: 'echo "gh: context deadline exceeded" >&2; exit 1' });
			await writeAnswer('allowing', policyList([policy({ name: POLICY_NAME })]));
			const script = await fs.readFile(path.join(directory, 'bin', 'gh'), 'utf8');
			await fs.writeFile(
				path.join(directory, 'bin', 'gh'),
				script.replace(
					/(\*actions\/policies\*\) )cat '[^']*'/,
					`$1if [ -f '${file('posted.json')}' ]; then cat '${allowing}'; else cat '${file('list.answer')}'; fi`
				)
			);
			await setup({ actions_policy: true });
			assert.match(
				printed(),
				/✓ The Actions event policy "Allow Harper previews \(preview\.yaml\)" on acme\/shop already allows/
			);
			assert.doesNotMatch(printed(), /could not create/);
		});

		it('prints no second create command when a request that timed out leaves none to see yet', async () => {
			await fakeGh({ create: 'echo "gh: context deadline exceeded" >&2; exit 1' });
			await setup({ actions_policy: true });
			assert.ok(await wasPosted());
			assert.strictEqual((await policyCalls()).filter((call) => call.includes('POST')).length, 1);
			assert.match(
				printed(),
				/Setup could not create the policy \(gh: context deadline exceeded\)\. It may have been created anyway: look in Settings > Actions > Policies\./
			);
			assert.doesNotMatch(printed(), /printf '%s'/);
			assert.match(printed().split('\n').at(-1), /^ {2}Setup could not tell whether an Actions event policy allows/);
		});

		it('says a policy may exist when a failed request leaves the policies unreadable', async () => {
			await fakeGh({ create: 'echo "gh: context deadline exceeded" >&2; exit 1' });
			const script = await fs.readFile(path.join(directory, 'bin', 'gh'), 'utf8');
			await fs.writeFile(
				path.join(directory, 'bin', 'gh'),
				script.replace(
					/(\*actions\/policies\*\) )cat '[^']*'/,
					`$1if [ -f '${file('posted.json')}' ]; then ${forbidden}; else cat '${file('list.answer')}'; fi`
				)
			);
			await setup({ actions_policy: true });
			assert.match(
				printed(),
				/Setup could not create the policy \(gh: context deadline exceeded\)\. It may have been created anyway: look in Settings > Actions > Policies\./
			);
			assert.doesNotMatch(printed(), /printf '%s'/);
			assert.match(printed().split('\n').at(-1), /^ {2}Setup could not tell whether an Actions event policy allows/);
		});

		it('creates its own policy beside one that only a pattern says covers the file', async () => {
			await fakeGh({
				list: policyList([
					policy({
						name: 'Broad',
						conditions: { workflow_path: { include: ['.github/workflows/*.yaml'], exclude: [] } },
					}),
				]),
			});
			await setup({ actions_policy: true });
			assert.ok(await wasPosted());
			assert.doesNotMatch(printed(), /already allows/);
		});

		it('does not take an exclude pattern as leaving the file out of a blocking policy', async () => {
			const pushOnly = [{ type: 'restrict_action_events', parameters: { allowed_events: ['push'] } }];
			await fakeGh({
				list: policyList([
					policy({ conditions: { workflow_path: { include: [], exclude: ['**/preview.yaml'] } }, rules: pushOnly }),
				]),
			});
			await setup({ actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.match(printed(), /leaves out pull_request_target: add pull_request_target to its allowed events/);
		});

		it('creates none beside a turned-off policy for the file that comes without its rules', async () => {
			const { rules, ...withoutRules } = policy({ name: 'Off', enforcement: 'disabled' });
			assert.ok(rules);
			await fakeGh({ list: policyList([withoutRules]) });
			await setup({ actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.match(printed(), /GitHub did not show the rules of policy "Off"/);
		});

		it('does not count a policy for every workflow as allowing the file when an exclude pattern may leave it out', async () => {
			await fakeGh({
				list: policyList([
					policy({
						name: 'All but previews',
						conditions: { workflow_path: { include: ['~ALL'], exclude: ['**/preview.yaml'] } },
					}),
				]),
			});
			await setup({ actions_policy: true });
			assert.ok(await wasPosted());
			assert.doesNotMatch(printed(), /already allows/);
		});

		it('creates none on a partial list, when a page comes back empty before the total', async () => {
			const unrelated = Array.from({ length: 30 }, (_, index) =>
				policy({
					id: index + 2,
					conditions: { workflow_path: { include: [`.github/workflows/other-${index}.yaml`], exclude: [] } },
				})
			);
			await fakeGh({ list: policyList(unrelated, 40), page2: policyList([], 40) });
			await setup({ actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.match(printed(), /Setup could not read its Actions policies \(GitHub listed 30 of 40 policies\)/);
		});

		it('creates none beside a repository policy listed without its conditions or rules', async () => {
			const { rules, conditions, ...summary } = policy({ name: 'Summary', enforcement: 'disabled' });
			assert.ok(rules && conditions);
			await fakeGh({ list: policyList([summary]) });
			await setup({ actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.match(printed(), /GitHub did not show the rules of policy "Summary"/);
		});

		it('does not create the policy when it cannot read the policies again just before', async () => {
			await fakeGh();
			const script = await fs.readFile(path.join(directory, 'bin', 'gh'), 'utf8');
			const seen = file('listed-once');
			await fs.writeFile(
				path.join(directory, 'bin', 'gh'),
				script.replace(
					/(\*actions\/policies\*\) )cat '[^']*'/,
					`$1if [ -f '${seen}' ]; then ${forbidden}; else touch '${seen}'; cat '${file('list.answer')}'; fi`
				)
			);
			await setup({ actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.match(printed(), /Setup could not read its Actions policies again \(gh: Must have admin rights/);
			assert.match(printed().split('\n').at(-1), /^ {2}Setup could not tell whether an Actions event policy allows/);
		});

		describe('a step after enable_previews that fails (harper#3806)', () => {
			const { publicKey } = generateKeyPairSync('rsa', {
				modulusLength: 2048,
				publicKeyEncoding: { type: 'spki', format: 'pem' },
				privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
			});
			let failOn;
			const variableCreated = async () =>
				(await ghCalls()).some((call) => call.includes('POST') && call.includes('actions/variables'));

			beforeEach(() => {
				failOn = undefined;
				prompts.password = async () => 'a-token';
				const stub = cliOperationsModule.cliOperations;
				cliOperationsModule.cliOperations = async (request, skipLog, options) => {
					if (request.operation === failOn) {
						assert.deepStrictEqual(options, { exit: false });
						throw new cliOperationsModule.CliOperationFailure('the secrets store is read-only');
					}
					if (request.operation === 'get_secrets_public_key') return { public_key: publicKey, fingerprint: 'kid' };
					if (request.operation === 'grant_secret') return { grants: ['shop-pr-*'] };
					return stub(request, skipLog, options);
				};
			});

			it('still writes the workflow, creates the policy and sets the variable when the credential fails to seal', async () => {
				const failures = {
					set_secret:
						/The cluster is set up, but the GitHub credential was not stored \(the secrets store is read-only\)\. Run setup again with credential=true to seal it\./,
					grant_secret:
						/The cluster is set up and holds the GitHub credential as secret "deploy\.shop-pr-_\.git\.github\.com", but granting it to previews failed \(the secrets store is read-only\), so they may not be able to use it\. Run setup again with credential=true to grant it\./,
				};
				for (const [operation, failure] of Object.entries(failures)) {
					failOn = operation;
					output.length = 0;
					await fs.rm(path.join(directory, WORKFLOW), { force: true });
					await fs.rm(file('posted.json'), { force: true });
					await fs.rm(file('gh.log'), { force: true });
					await assert.rejects(setup({ credential: true, actions_policy: true }), failure);
					assert.ok(await workflowPresent(), operation);
					assert.ok(await wasPosted(), operation);
					assert.ok(await variableCreated(), operation);
				}
			});

			it('creates no policy once it finds the variable naming another cluster', async () => {
				const marker = file('enabled.marker');
				await fakeGh({
					variable: `if [ -f '${marker}' ]; then echo https://other.example.com:9925/; else ${absentVariable}; fi`,
					variableCreate: 'echo "gh: Already exists (HTTP 409)" >&2; exit 1',
				});
				const stub = cliOperationsModule.cliOperations;
				cliOperationsModule.cliOperations = async (request, ...rest) => {
					if (request.operation === 'enable_previews') await fs.writeFile(marker, '');
					return stub(request, ...rest);
				};
				await assert.rejects(
					setup({ actions_policy: true }),
					/variable on acme\/shop is https:\/\/other\.example\.com:9925\/, so its workflows deploy there[\s\S]*\nThe Actions event policy was not created, since HARPER_PREVIEW_TARGET names another cluster, where the workflow's runs would deploy\./
				);
				assert.strictEqual(await wasPosted(), false);
				assert.ok(await workflowPresent());
			});

			it('still sets the variable, and creates no policy for a starter it did not write, when the workflow appeared during setup', async () => {
				const stub = cliOperationsModule.cliOperations;
				cliOperationsModule.cliOperations = async (request, ...rest) => {
					if (request.operation === 'enable_previews') await writeCheckoutWorkflow('someone else wrote this\n');
					return stub(request, ...rest);
				};
				await assert.rejects(
					setup({ actions_policy: true }),
					/The cluster is set up, but \.github\/workflows\/preview\.yaml appeared while setup ran, so setup did not write it\. Run setup again to check it\.\nThe Actions event policy was not created/
				);
				assert.strictEqual(await fs.readFile(path.join(directory, WORKFLOW), 'utf8'), 'someone else wrote this\n');
				assert.deepStrictEqual(await fs.readdir(path.dirname(path.join(directory, WORKFLOW))), ['preview.yaml']);
				assert.strictEqual(await wasPosted(), false);
				assert.ok(await variableCreated());
			});

			it('reports every step that did not finish', async () => {
				failOn = 'set_secret';
				await fakeGh({ variableCreate: 'echo "gh: HTTP 403" >&2; exit 1' });
				await assert.rejects(
					setup({ credential: true, actions_policy: true }),
					/credential was not stored[\s\S]*repository variable was not set/
				);
				assert.ok(await workflowPresent());
			});
		});

		it('reads nothing from GitHub for the policy with actions_policy=false, and does not say GitHub blocks the runs (harper#5205 review)', async () => {
			await fakeGh({ list: policyList([policy()]) });
			await setup({ actions_policy: false });
			const text = printed();
			assert.deepStrictEqual(await policyCalls(), []);
			assert.ok(
				(await ghCalls()).every(
					(call) => !call.includes('contents/') || call.includes('contents/.github/workflows/preview.yaml?ref=main')
				)
			);
			assert.match(text, /Setup did not check or create one \(actions_policy=false\)\./);
			assert.doesNotMatch(text, /until then|can deploy previews/);
			assert.strictEqual(
				text.split('\n').at(-1),
				'  With actions_policy=false, setup did not check whether an Actions event policy allows pull_request_target ' +
					'for .github/workflows/preview.yaml: GitHub blocks its runs unless one does, as above. Commit ' +
					'.github/workflows/preview.yaml once one does.'
			);
		});

		it('reports a policy that already allows a workflow other than its starter, and ends with success (harper#5205 review)', async () => {
			await writeCheckoutWorkflow(dispatchWorkflow());
			await fakeGh({ list: policyList([policy()]), contents: dispatchWorkflow() });
			await setup({ write_workflow: undefined, actions_policy: true });
			const text = printed();
			assert.strictEqual(await wasPosted(), false);
			assert.match(
				text,
				/✓ The Actions event policy "Previews" on acme\/shop already allows pull_request_target for \.github\/workflows\/preview\.yaml\./
			);
			assert.doesNotMatch(text, /blocks its runs|blocks pull_request_target/);
			assert.match(text.split('\n').at(-1), /✓ acme\/shop can deploy previews of shop to /);
		});

		it('names a policy that blocks a workflow other than its starter, and says a pattern leaves it unknown (harper#5205 review)', async () => {
			await writeCheckoutWorkflow(dispatchWorkflow());
			const blocking = policy({
				rules: [{ type: 'restrict_action_events', parameters: { allowed_events: ['push'] } }],
			});
			await fakeGh({ list: policyList([blocking]), contents: dispatchWorkflow() });
			await setup({ write_workflow: undefined, actions_policy: true });
			assert.match(
				printed(),
				/Policy "Previews" is Active for \.github\/workflows\/preview\.yaml and its Restrict events leaves out pull_request_target/
			);
			assert.match(printed().split('\n').at(-1), /GitHub blocks its runs until then\.$/);

			output.length = 0;
			const throughPattern = policy({
				conditions: { workflow_path: { include: ['.github/workflows/*.yaml'], exclude: [] } },
			});
			await fakeGh({ list: policyList([throughPattern]), contents: dispatchWorkflow() });
			await setup({ write_workflow: undefined, actions_policy: true });
			assert.match(printed().split('\n').at(-1), /^ {2}Setup could not tell whether an Actions event policy allows/);
			assert.strictEqual(await wasPosted(), false);
		});

		it('ends with the copy on the default branch of a workflow setup did not write, and of a private repository (harper#5205 review)', async () => {
			const custom = dispatchWorkflow();
			await writeCheckoutWorkflow(custom);
			await fakeGh({ list: policyList([policy()]) });
			await setup({ write_workflow: undefined });
			assert.strictEqual(
				printed().split('\n').at(-1),
				'  .github/workflows/preview.yaml is not on main yet: commit it there, since pull_request_target runs that copy.'
			);
			assert.ok((await ghCalls()).some((call) => call.includes('contents/.github/workflows/preview.yaml?ref=main')));

			output.length = 0;
			await fakeGh({ list: policyList([policy()]), contents: starterPreviewWorkflow({ app: 'shop', branch: 'main' }) });
			await setup({ write_workflow: undefined });
			assert.match(printed().split('\n').at(-1), /preview\.yaml on main is not the copy in this checkout/);

			output.length = 0;
			await fakeGh({ list: policyList([policy()]), contents: custom });
			await setup({ write_workflow: undefined });
			assert.match(printed().split('\n').at(-1), /✓ acme\/shop can deploy previews of shop to /);

			output.length = 0;
			const starter = starterPreviewWorkflow({ app: 'shop', branch: 'main', credential: true });
			await writeCheckoutWorkflow(starter);
			await fakeGh({
				repositoryAnswer: { ...publicRepository(), private: true, visibility: 'private' },
				contents: custom,
			});
			await setup({ write_workflow: undefined });
			assert.match(printed(), /preview\.yaml on main is not the copy in this checkout/);
			assert.doesNotMatch(printed(), /can deploy previews/);

			output.length = 0;
			await fs.rm(path.join(directory, WORKFLOW));
			await fakeGh({ list: policyList([policy()]), contents: custom });
			await setup({ write_workflow: true });
			assert.match(printed(), /preview\.yaml on main is not the copy in this checkout/);
			assert.doesNotMatch(printed(), /can deploy previews/);
			await writeCheckoutWorkflow(starter);

			output.length = 0;
			await fs.rm(path.join(directory, WORKFLOW));
			await fakeGh({
				repositoryAnswer: { ...publicRepository(), private: true, visibility: 'private' },
				contents: custom,
			});
			await setup({ write_workflow: true, credential: false });
			assert.match(printed(), /preview\.yaml on main is not the copy in this checkout/);
			assert.doesNotMatch(printed(), /can deploy previews/);

			output.length = 0;
			await fs.rm(path.join(directory, WORKFLOW));
			await setup({ write_workflow: true, build: true });
			assert.match(
				printed(),
				/preview-build\.yaml on main is not the copy in this checkout, which is the one setup checked/
			);
			await fs.rm(path.join(directory, '.github', 'workflows', 'preview-build.yaml'));
			await writeCheckoutWorkflow(starter);

			output.length = 0;
			const throughPattern = policy({
				conditions: { workflow_path: { include: ['.github/workflows/*.yaml'], exclude: [] } },
			});
			await fakeGh({ list: policyList([throughPattern]), contents: custom });
			await setup({ write_workflow: undefined, credential: false });
			assert.match(
				printed().split('\n').at(-1),
				/in place of the copy there, then run setup again to create its Actions event policy\. Setup could not tell whether/
			);

			output.length = 0;
			await fakeGh({ list: { script: forbidden }, contents: custom });
			await setup({ write_workflow: undefined });
			assert.match(printed(), /Setup could not read its Actions policies/);
			assert.match(printed(), /preview\.yaml on main is not the copy in this checkout/);
		});

		it('ends with the copy on the default branch when a policy allows its starter there (harper#5205 review)', async () => {
			await writeCheckoutWorkflow(starterPreviewWorkflow({ app: 'shop', branch: 'main' }));
			await fakeGh({ list: policyList([policy()]), contents: 'name: Preview\non:\n  push:\njobs: {}\n' });
			await setup({ write_workflow: undefined });
			assert.strictEqual(
				printed().split('\n').at(-1),
				'  .github/workflows/preview.yaml on main is not the copy in this checkout, and pull_request_target runs that ' +
					'one: commit this one there.'
			);

			output.length = 0;
			await fakeGh({ list: policyList([policy()]), contents: { script: forbidden } });
			await setup({ write_workflow: undefined });
			assert.strictEqual(
				printed().split('\n').at(-1),
				'  Setup could not read .github/workflows/preview.yaml on main: make sure it is the copy in this checkout, ' +
					'which pull_request_target runs.'
			);
		});

		it('says it could not tell when only a pattern policy may allow the starter it does not create one for (harper#5205 review)', async () => {
			const throughPattern = policy({
				conditions: { workflow_path: { include: ['.github/workflows/*.yaml'], exclude: [] } },
			});
			await fakeGh({ list: policyList([throughPattern]) });
			await setup();
			assert.strictEqual(await wasPosted(), false);
			assert.strictEqual(
				printed().split('\n').at(-1),
				'  Setup could not tell whether an Actions event policy allows pull_request_target for ' +
					'.github/workflows/preview.yaml: GitHub blocks its runs unless one does, as above. Commit ' +
					'.github/workflows/preview.yaml once one does.'
			);
		});

		it('carries what it could not verify in the workflow to the end, even when a policy allows it (harper#5205 review)', async () => {
			const custom = dispatchWorkflow().replace('    branches: ["main"]', '    branches: ["m*"]');
			await writeCheckoutWorkflow(custom);
			await fakeGh({ list: policyList([policy()]), contents: custom });
			await setup({ write_workflow: undefined, actions_policy: true });
			const lines = printed().split('\n');
			assert.match(lines.join('\n'), /already allows pull_request_target/);
			assert.doesNotMatch(lines.join('\n'), /can deploy previews/);
			assert.match(
				lines.at(-1),
				/^ {2}Not verified from \.github\/workflows\/preview\.yaml: that m\* matches "main"\.$/
			);
		});

		it('ends with every reminder that applies, the policy last (harper#5205 review)', async () => {
			const starter = starterPreviewWorkflow({ app: 'shop', branch: 'main' });
			await writeCheckoutWorkflow(starter);
			await fs.writeFile(
				path.join(directory, 'config.yaml'),
				"'@harperfast/nextjs':\n  package: '@harperfast/nextjs'\n  prebuilt: true\n"
			);
			await fakeGh({ list: { script: forbidden }, contents: starter });
			await setup({ write_workflow: undefined, build: true });
			const lines = printed().split('\n');
			assert.doesNotMatch(lines.join('\n'), /can deploy previews/);
			assert.match(lines.at(-2), /The application config serves a prebuilt Next\.js app/);
			assert.match(lines.at(-1), /^ {2}Setup could not tell whether an Actions event policy allows/);
		});

		it('does not say GitHub blocks the runs when it could not read the policies (harper#5205 review)', async () => {
			await writeCheckoutWorkflow(dispatchWorkflow());
			await fakeGh({ list: { script: forbidden }, contents: dispatchWorkflow() });
			await setup({ write_workflow: undefined, actions_policy: true });
			const text = printed();
			assert.doesNotMatch(text, /GitHub blocks its runs until then|can deploy previews/);
			assert.strictEqual(
				text.split('\n').at(-1),
				'  Setup could not tell whether an Actions event policy allows pull_request_target for ' +
					'.github/workflows/preview.yaml: GitHub blocks its runs unless one does, as above.'
			);
		});

		it('checks that the cluster holds the credential a kept workflow fetches with, and ends with what is missing (harper#5205 review)', async () => {
			const privateRepository = { ...publicRepository(), private: true, visibility: 'private' };
			const secret = 'deploy.shop-pr-_.git.github.com';
			let listed;
			const stub = cliOperationsModule.cliOperations;
			const { publicKey } = generateKeyPairSync('rsa', {
				modulusLength: 2048,
				publicKeyEncoding: { type: 'spki', format: 'pem' },
				privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
			});
			cliOperationsModule.cliOperations = async (request, ...rest) => {
				if (request.operation === 'get_secrets_public_key') return { public_key: publicKey, fingerprint: 'kid' };
				if (request.operation === 'grant_secret') return { grants: ['shop-pr-*'] };
				if (request.operation !== 'list_secrets') return stub(request, ...rest);
				if (listed instanceof Error) throw listed;
				return listed;
			};
			const held = (overrides = {}) => ({
				secrets: [{ name: secret, grants: ['shop-pr-*'], kid_matches_custody: true, ...overrides }],
			});
			const run = async (extra = {}) => {
				output.length = 0;
				await setup({ write_workflow: undefined, ...extra });
				return printed();
			};
			for (const [workflow, fetches] of [
				[starterPreviewWorkflow({ app: 'shop', branch: 'main', credential: true }), ''],
				[dispatchWorkflow(), ', if .github/workflows/preview.yaml has the cluster fetch them'],
			]) {
				await writeCheckoutWorkflow(workflow);
				await fakeGh({ repositoryAnswer: privateRepository, contents: workflow });
				const missing =
					"  acme/shop is private, and the cluster holds no credential granted to shop-pr-* to fetch each PR's commit " +
					`with${fetches}. Run setup again with credential=true to seal one.`;
				for (const answer of [
					{ secrets: [] },
					held({ grants: ['shop'] }),
					held({ kid_matches_custody: false }),
					{ secrets: [{ name: 'deploy.shop.git.github.com', grants: ['shop-pr-*'], kid_matches_custody: true }] },
				]) {
					listed = answer;
					const text = await run();
					assert.doesNotMatch(text, /can deploy previews|until a credential is set up/, JSON.stringify(answer));
					assert.strictEqual(text.split('\n').at(-1), missing, JSON.stringify(answer));
				}

				listed = new Error('list_secrets is not an operation on this cluster');
				assert.strictEqual(
					(await run()).split('\n').at(-1),
					"  acme/shop is private, and setup could not check that the cluster holds a credential to fetch each PR's " +
						`commit with${fetches} (list_secrets is not an operation on this cluster). If no earlier run sealed one, ` +
						'run setup again with credential=true.'
				);

				listed = held();
				const heldLine = (await run()).split('\n').at(-1);
				if (fetches) {
					assert.strictEqual(
						heldLine,
						'  acme/shop is private, and setup did not check that .github/workflows/preview.yaml passes ' +
							"credential: true to deploy-action, which fetches each PR's commit with the credential the cluster " +
							'holds. Pass credential=false once you have checked it.'
					);
				} else {
					assert.match(heldLine, /✓ acme\/shop can deploy previews of shop to /);
				}
			}

			await fs.rm(path.join(directory, WORKFLOW));
			listed = { secrets: [] };
			const unread = await run({ allow_unverified: true });
			assert.match(
				unread,
				/holds no credential granted to shop-pr-\* to fetch each PR's commit with, if \.github\/workflows\/preview\.yaml has the cluster fetch them/
			);
			assert.doesNotMatch(unread, /until a credential is set up/);

			await assert.rejects(
				setup({ write_workflow: undefined, host: 'ghe.example.com' }),
				/Previews fetch each PR's commit from github\.com, so host= can only be github\.com\. Nothing was changed\./
			);

			listed = { secrets: [] };
			await writeCheckoutWorkflow(dispatchWorkflow());
			await fakeGh({ repositoryAnswer: privateRepository, contents: dispatchWorkflow() });
			assert.match((await run({ credential: false })).split('\n').at(-1), /✓ acme\/shop can deploy previews/);
			prompts.password = async () => 'a-token';
			assert.strictEqual(
				(await run({ credential: true })).split('\n').at(-1),
				'  acme/shop is private, and setup did not check that .github/workflows/preview.yaml passes ' +
					"credential: true to deploy-action, which fetches each PR's commit with the credential the cluster " +
					'holds. Pass credential=false once you have checked it.'
			);
			const starter = starterPreviewWorkflow({ app: 'shop', branch: 'main', credential: true });
			await writeCheckoutWorkflow(starter);
			await fakeGh({ repositoryAnswer: privateRepository, contents: starter });
			assert.match((await run({ credential: false })).split('\n').at(-1), /holds no credential granted to shop-pr-\*/);
		});

		it('ends with the prebuilt Next.js reminder, not success, unless build=false (harper#5205 review)', async () => {
			const starter = starterPreviewWorkflow({ app: 'shop', branch: 'main' });
			await writeCheckoutWorkflow(starter);
			await fs.writeFile(
				path.join(directory, 'config.yaml'),
				"'@harperfast/nextjs':\n  package: '@harperfast/nextjs'\n  prebuilt: true\n"
			);
			await fakeGh({ list: policyList([policy()]), contents: starter });
			for (const build of [true, undefined]) {
				output.length = 0;
				await setup({ write_workflow: undefined, build });
				const text = printed();
				assert.doesNotMatch(text, /can deploy previews/, String(build));
				assert.strictEqual(
					text.split('\n').at(-1),
					"  The application config serves a prebuilt Next.js app, and .github/workflows/preview.yaml deploys the PR's " +
						'commit by reference, which has no build. To deploy a build, remove .github/workflows/preview.yaml and run ' +
						'setup again with write_workflow=true build=true.',
					String(build)
				);
			}
			output.length = 0;
			await setup({ write_workflow: undefined, build: false });
			assert.match(printed().split('\n').at(-1), /✓ acme\/shop can deploy previews of shop to /);
		});

		it('refuses an actions_policy= that is not true or false before it changes anything', async () => {
			await assert.rejects(setup({ actions_policy: 'no' }), /`actions_policy=` is `true` or `false`/);
			assert.strictEqual(enabled(), false);
		});

		it('does not read or create a policy for a private repository', async () => {
			await fakeGh({ repositoryAnswer: { ...publicRepository(), private: true, visibility: 'private' } });
			await setup({ actions_policy: true });
			assert.deepStrictEqual(await policyCalls(), []);
			assert.ok(
				(await ghCalls()).every(
					(call) => !call.includes('contents/') || call.includes('contents/.github/workflows/preview.yaml?ref=main')
				)
			);
			assert.doesNotMatch(printed(), /Actions event policy|is public/);
		});

		it('prints only the command when not interactive and not told to create it', async () => {
			await setup();
			const text = printed();
			assert.strictEqual(await wasPosted(), false);
			assert.match(text, /acme\/shop is public: from December 2, 2026, GitHub Actions blocks pull_request_target/);
			assert.match(text, /Setup creates the policy with actions_policy=true\./);
			assert.match(
				text,
				/Commit \.github\/workflows\/preview\.yaml once an Actions event policy allows pull_request_target for it/
			);
			assert.match(text, /\| gh api --hostname github\.com --method POST/);
			assert.ok(text.indexOf('is public') < text.indexOf('The cluster is set up for previews of shop'));
			assert.doesNotMatch(text, /can deploy previews/);
		});

		it('asks once when interactive, yes by default, and a no prints the command', async () => {
			setInteractive(true);
			const asked = [];
			prompts.input = async (config) => {
				asked.push(config);
				return 'yes';
			};
			await setup();
			assert.strictEqual(asked.length, 1);
			assert.strictEqual(asked[0].default, 'yes');
			assert.match(asked[0].message, /lets only pull_request_target start \.github\/workflows\/preview\.yaml\?$/);
			assert.ok(await wasPosted());

			output.length = 0;
			await fs.rm(file('posted.json'));
			await fs.rm(path.join(directory, WORKFLOW));
			prompts.input = async () => 'no';
			await setup();
			assert.strictEqual(await wasPosted(), false);
			assert.match(printed(), /Setup did not create one\.[\s\S]*printf '%s' /);
		});

		it('does not ask an account that is not an admin', async () => {
			setInteractive(true);
			let asked = false;
			prompts.input = async () => {
				asked = true;
				return 'yes';
			};
			await fakeGh({ repositoryAnswer: publicRepository({ push: true, admin: false }) });
			await setup();
			assert.strictEqual(asked, false);
			assert.strictEqual(await wasPosted(), false);
			assert.match(printed(), /the gh account is not an admin of acme\/shop, which a policy takes/);
		});

		it('creates none for a workflow file name a policy would read as a pattern', async () => {
			await setup({ workflow: '.github/workflows/preview+.yaml', actions_policy: true });
			assert.strictEqual(await wasPosted(), false);
			assert.match(printed(), /a policy reads \.github\/workflows\/preview\+\.yaml as a pattern/);
		});

		it('keeps the conditional steps, and reads no policy, when the repository visibility is unknown', async () => {
			const unknown = publicRepository();
			delete unknown.visibility;
			await fakeGh({ repositoryAnswer: unknown });
			await setup({ actions_policy: true });
			assert.match(printed(), /If acme\/shop is public: from December 2, 2026/);
			assert.match(printed(), /targets only \.github\/workflows\/preview\.yaml and its Restrict events/);
			assert.deepStrictEqual(await policyCalls(), []);
			assert.doesNotMatch(printed(), /can deploy previews/);
			assert.ok(
				printed().endsWith(
					'If acme/shop is public, previews start once an Actions event policy allows pull_request_target for ' +
						'.github/workflows/preview.yaml, as above.'
				),
				printed()
			);
		});

		it('names a workflow that was already there', async () => {
			const custom = path.join('.github', 'workflows', 'pr.yml');
			await fs.mkdir(path.dirname(path.join(directory, custom)), { recursive: true });
			await fs.writeFile(path.join(directory, custom), starterPreviewWorkflow({ app: 'shop', branch: 'main' }));
			await setup({ workflow: '.github/workflows/pr.yml', write_workflow: undefined, actions_policy: true });
			assert.strictEqual((await posted()).name, 'Allow Harper previews (pr.yml)');
			assert.deepStrictEqual((await posted()).conditions.workflow_path.include, ['.github/workflows/pr.yml']);
		});

		it('says nothing for an internal repository, which GitHub does not block', async () => {
			await fakeGh({ repositoryAnswer: { ...publicRepository(), private: false, visibility: 'internal' } });
			await setup();
			assert.doesNotMatch(printed(), /pull_request_target in public repositories/);
			assert.deepStrictEqual(await policyCalls(), []);
		});

		it('is created after the repository variable, even when setting the variable fails', async () => {
			await fakeGh({ variableCreate: 'echo "gh: HTTP 403" >&2; exit 1' });
			await assert.rejects(setup({ actions_policy: true }), /repository variable was not set/);
			assert.ok(await wasPosted());
			assert.match(printed(), /✓ Created the Actions event policy/);
		});

		it('is printed when setup stops at the repository variable, before it enables anything', async () => {
			await fakeGh({ variable: 'echo https://other.example.com:9925/' });
			await assert.rejects(setup(), /Nothing was changed/);
			assert.strictEqual(enabled(), false);
			assert.strictEqual(await wasPosted(), false);
			assert.match(printed(), /acme\/shop is public/);
		});

		it('keeps the starter workflow comment that links to the guide', async () => {
			await setup();
			assert.match(
				await fs.readFile(path.join(directory, WORKFLOW), 'utf8'),
				/^# From December 2, 2026, in a public repository, pull_request_target runs only if an Actions event policy targeting this repository and this file allows it\. https:\/\/docs\.github\.com\/actions\/how-tos\/administer\/control-workflow-execution$/m
			);
		});
	});
});
