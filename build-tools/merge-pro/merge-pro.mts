#!/usr/bin/env node
// Builds a branch of HarperFast/harper with HarperFast/harper-pro merged under pro/, from fresh clones
// of both repos at one branch name. Usage and what each commit does: build-tools/merge-pro/README.md.
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { steps, type Context } from './steps.mts';

const scriptDir = dirname(fileURLToPath(import.meta.url));

const { values } = parseArgs({
	options: {
		'branch': { type: 'string' },
		'work': { type: 'string' },
		'harper-url': { type: 'string', default: 'git@github.com:HarperFast/harper.git' },
		'pro-url': { type: 'string', default: 'git@github.com:HarperFast/harper-pro.git' },
		'harper-ref': { type: 'string' },
		'pro-ref': { type: 'string' },
		'out-branch': { type: 'string' },
		'force': { type: 'boolean', default: false },
		'trailer': { type: 'string', multiple: true, default: [] },
		'help': { type: 'boolean', default: false },
	},
});

if (values.help || !values.branch || !values.work) {
	console.log(`Usage: node build-tools/merge-pro/merge-pro.mts --branch <main|v5.4|…> --work <empty dir>
       [--harper-url <url>] [--pro-url <url>] [--harper-ref <sha>] [--pro-ref <sha>]
       [--out-branch <name>] [--force] [--trailer '<Key: value>']…

Clones both repos at --branch into --work, imports harper-pro's history under pro/, merges it, and adds
the follow-up commits. The result is <work>/harper on --out-branch (default merge-harper-pro-<branch>).
Nothing is pushed. Needs git-filter-repo (pip install git-filter-repo) and network access to npm.`);
	process.exit(values.help ? 0 : 2);
}

const branch = values.branch;
const work = resolve(values.work);
const outBranch = values['out-branch'] ?? `merge-harper-pro-${branch.replace(/[^\w.-]/g, '-')}`;

export function run(command: string, args: string[], cwd: string, options: { input?: string; quiet?: boolean } = {}) {
	const result = spawnSync(command, args, {
		cwd,
		input: options.input,
		encoding: 'utf8',
		maxBuffer: 1 << 30,
		stdio: ['pipe', 'pipe', options.quiet ? 'pipe' : 'inherit'],
		shell: process.platform === 'win32' && (command === 'npm' || command === 'npx'),
	});
	if (result.status !== 0) {
		throw new Error(`${command} ${args.join(' ')} failed in ${cwd} (exit ${result.status})\n${result.stderr ?? ''}`);
	}
	return result.stdout.trim();
}

const git = (cwd: string, ...args: string[]) => run('git', args, cwd);
const trailers = values.trailer.length ? `\n\n${values.trailer.join('\n')}` : '';
const commit = (cwd: string, message: string) => git(cwd, 'commit', '--quiet', '-m', message + trailers);

function filterRepoCommand(): string[] {
	if (process.env.GIT_FILTER_REPO) return [process.env.GIT_FILTER_REPO];
	const probe = spawnSync('git', ['filter-repo', '--version'], { encoding: 'utf8' });
	if (probe.status === 0) return ['git', 'filter-repo'];
	throw new Error(
		'git-filter-repo is required: `pip install git-filter-repo` or `brew install git-filter-repo`, or set GIT_FILTER_REPO to its path'
	);
}

// GitHub links `#N` and `owner/repo#N` in commit messages to the repo hosting the commit. Imported into
// harper, harper-pro's references would attach to unrelated harper issues and PRs, and a `Fixes #N`
// would close a harper issue on merge. `repo#N` keeps the reference readable and links nothing. Rules
// run in order; the second cannot match the first's output, which is preceded by a word character.
const messageRules = [
	'regex:(?i)\\b[A-Za-z0-9_.-]+/([A-Za-z0-9_.-]+)#(\\d+)\\b==>\\1#\\2',
	'regex:(?i)(?<![\\w/#.-])(?:GH-|#)(\\d+)\\b==>harper-pro#\\1',
];

const MARKER = '.merge-pro-work';

function main() {
	const filterRepo = filterRepoCommand();
	if (existsSync(work) && readdirSync(work).length > 0) {
		if (!values.force) throw new Error(`${work} is not empty; pass --force to replace it`);
		// --force replaces only a work directory this script created.
		const marker = join(work, MARKER);
		if (!existsSync(marker) || readFileSync(marker, 'utf8').trim() !== work) {
			throw new Error(`${work} was not created by this script; not removing it`);
		}
		rmSync(work, { recursive: true, force: true });
	}
	mkdirSync(work, { recursive: true });
	writeFileSync(join(work, MARKER), `${work}\n`);
	const harper = join(work, 'harper');
	const pro = join(work, 'harper-pro');

	console.log(`\n== Cloning ${values['harper-url']} and ${values['pro-url']} at ${branch}`);
	git(work, 'clone', '--quiet', '--single-branch', '--no-tags', '--branch', branch, values['harper-url'], harper);
	git(work, 'clone', '--quiet', '--single-branch', '--no-tags', '--branch', branch, values['pro-url'], pro);
	if (values['harper-ref']) git(harper, 'reset', '--quiet', '--hard', values['harper-ref']);
	if (values['pro-ref']) git(pro, 'reset', '--quiet', '--hard', values['pro-ref']);
	const harperSha = git(harper, 'rev-parse', 'HEAD');
	const proSha = git(pro, 'rev-parse', 'HEAD');
	const coreLink = git(pro, 'ls-tree', 'HEAD', 'core').split(/\s+/);
	if (coreLink[1] !== 'commit') throw new Error('harper-pro has no core submodule at HEAD');
	const corePointer = coreLink[2];
	const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', corePointer, harperSha], { cwd: harper });
	const pointerNote =
		ancestor.status === 0
			? `harper-pro's core pointer ${corePointer} is an ancestor of harper ${harperSha}`
			: `WARNING: harper-pro's core pointer ${corePointer} is NOT an ancestor of harper ${harperSha}; pro code is merged against a core it was never synced with`;
	console.log(pointerNote);
	// The pre-merge harper-pro checkout, kept for steps that compare against its files.
	const original = join(work, 'harper-pro-original');
	git(work, 'clone', '--quiet', '--no-checkout', pro, original);
	git(original, 'checkout', '--quiet', proSha);

	console.log('\n== Rewriting harper-pro history under pro/');
	const rules = join(work, 'message-rules.txt');
	writeFileSync(rules, messageRules.join('\n') + '\n');
	run(
		filterRepo[0],
		[...filterRepo.slice(1), '--force', '--to-subdirectory-filter', 'pro', '--replace-message', rules],
		pro
	);
	const proImported = git(pro, 'rev-parse', 'HEAD');

	console.log(`\n== Building ${outBranch}`);
	git(harper, 'switch', '--quiet', '-c', outBranch);
	const scriptTarget = join(harper, 'build-tools', 'merge-pro');
	rmSync(scriptTarget, { recursive: true, force: true });
	cpSync(scriptDir, scriptTarget, {
		recursive: true,
		filter: (source) => !/[\\/](node_modules|\.cache)([\\/]|$)/.test(source),
	});
	git(harper, 'add', '-A', 'build-tools/merge-pro');
	// Once this directory is on the base branch, a rerun copies identical files: nothing to commit.
	if (spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: harper }).status !== 0) {
		commit(harper, 'Add the harper-pro merge script\n\nbuild-tools/merge-pro builds this branch; see its README.');
	}

	git(harper, 'fetch', '--quiet', '--no-tags', pro, `HEAD:refs/merge-pro/imported`);
	git(harper, 'merge', '--quiet', '--allow-unrelated-histories', '--no-ff', '--no-commit', 'refs/merge-pro/imported');
	git(harper, 'rm', '--quiet', '--cached', 'pro/core');
	git(harper, 'rm', '--quiet', '-f', 'pro/.gitmodules');
	commit(
		harper,
		[
			`Merge harper-pro ${branch} into pro/`,
			'',
			`harper:     ${harperSha}`,
			`harper-pro: ${proSha} (imported under pro/ as ${proImported})`,
			'',
			"harper-pro's history is rewritten by git filter-repo --to-subdirectory-filter pro; issue and PR",
			'references in its commit messages read harper-pro#N so they do not link to this repository.',
			"The core submodule and pro/.gitmodules are dropped: this repository's root is what pro/core was.",
			pointerNote,
		].join('\n')
	);
	git(harper, 'update-ref', '-d', 'refs/merge-pro/imported');
	const mergeSha = git(harper, 'rev-parse', 'HEAD');

	const context: Context = { harper, original, branch, harperSha, proSha, scriptDir, run, git };
	for (const step of steps) {
		console.log(`\n== ${step.title}`);
		const message = step.apply(context);
		git(harper, 'add', '-A');
		const staged = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: harper });
		if (staged.status === 0) {
			console.log('(no changes)');
			continue;
		}
		commit(harper, message);
	}

	console.log(`\nDone: ${harper} on ${outBranch}`);
	console.log(
		execFileSync('git', ['log', '--oneline', '--first-parent', `${harperSha}..HEAD`], { cwd: harper, encoding: 'utf8' })
	);
	console.log(`merge commit ${mergeSha} tree: ${git(harper, 'rev-parse', `${mergeSha}^{tree}`)}`);
	console.log(`final tree: ${git(harper, 'rev-parse', 'HEAD^{tree}')}`);
}

main();
