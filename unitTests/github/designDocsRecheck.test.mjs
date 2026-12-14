import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { parse } from 'yaml';

const ROOT = resolve(import.meta.dirname, '../..');
const SCRIPT = join(ROOT, '.github/scripts/rerun-design-docs-lint.sh');
const workflow = parse(readFileSync(join(ROOT, '.github/workflows/design-docs-recheck.yml'), 'utf8'));
const hasJq = spawnSync('jq', ['--version']).status === 0;

const sha = (letter) => letter.repeat(40);
const pull = (number, letter, head = { ref: `topic-${number}`, repo: 'o/r' }) => ({
	number,
	head: { sha: sha(letter), ref: head.ref, repo: { full_name: head.repo } },
});
// Pagination can list a pull request twice when the list shifts under it.
const PULLS = [
	pull(1, 'a'),
	pull(1, 'a'),
	pull(2, 'b'),
	pull(3, 'c'),
	pull(4, 'd'),
	pull(5, 'e'),
	pull(6, 'f'),
	pull(7, '9', { ref: 'topic', repo: 'fork/r' }),
	pull(8, '8'),
	pull(9, '7', { ref: 'twin', repo: 'fork/r' }),
	pull(11, '6', { ref: 'reopened', repo: 'fork/r' }),
	pull(12, '5', { ref: 'old', repo: 'fork/r' }),
	pull(13, '4', { ref: 'stale', repo: 'fork/r' }),
	pull(14, '3'),
];
const FILES = {
	1: ['resources/Table.ts', 'resources/DESIGN.md'],
	2: ['resources/Table.ts', 'docs/DESIGN.md.md', 'prefix-DESIGN.md'],
	3: ['build-tools/design-docs-ceilings.json'],
	4: ['server/MAP.md'],
	5: ['a.ts', 'DESIGN.md'],
	6: ['b.ts', 'config/DESIGN.md'],
	7: ['c.ts', 'MAP.md'],
	8: ['d.ts', 'MAP.md'],
	9: ['e.ts', 'DESIGN.md'],
	11: ['f.ts', 'DESIGN.md'],
	12: ['g.ts', 'DESIGN.md'],
	13: ['h.ts', 'DESIGN.md'],
	// A rename away from a design-doc name is reported under its new name, with the old one beside it.
	14: [{ filename: 'resources/INDEX.txt', previous_filename: 'resources/MAP.md' }],
};
const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
const lintRun = (id, status, pulls = [], from = {}, conclusion = 'success', age = 1) => ({
	id,
	status,
	conclusion,
	created_at: daysAgo(age),
	pull_requests: pulls.map((number) => ({ number })),
	head_branch: from.ref,
	head_repository: { full_name: from.repo },
});
// Newest first, as the API lists them. Pull request 60, into a release branch, shares #6's head commit and has the newer
// run; a fork's run lists no pull request.
const RUNS = {
	[sha('a')]: [lintRun(101, 'completed', [1])],
	[sha('b')]: [lintRun(102, 'completed', [2])],
	[sha('c')]: [lintRun(103, 'completed', [3], {}, 'action_required')],
	[sha('d')]: [lintRun(104, 'in_progress', [4])],
	[sha('e')]: [lintRun(105, 'completed', [5])],
	[sha('f')]: [lintRun(206, 'completed', [60]), lintRun(106, 'completed', [6])],
	[sha('9')]: [
		lintRun(207, 'completed', [], { ref: 'other-topic', repo: 'fork/r' }),
		lintRun(107, 'completed', [], { ref: 'topic', repo: 'fork/r' }),
	],
	[sha('8')]: [lintRun(208, 'completed', []), lintRun(108, 'completed', [8])],
	// The same fork branch and commit also feeds a pull request into another base: its run cannot be told apart.
	[sha('7')]: [
		lintRun(209, 'completed', [], { ref: 'twin', repo: 'fork/r' }),
		lintRun(109, 'completed', [], { ref: 'twin', repo: 'fork/r' }),
	],
	// A fork pull request reopened at the same commit: the newer run is still going, so the older one is not re-run.
	[sha('6')]: [
		lintRun(211, 'in_progress', [], { ref: 'reopened', repo: 'fork/r' }),
		lintRun(111, 'completed', [], { ref: 'reopened', repo: 'fork/r' }),
	],
	// Past GitHub's 30-day re-run window, a run cannot be re-run.
	[sha('5')]: [
		lintRun(212, 'completed', [], { ref: 'old', repo: 'fork/r' }),
		lintRun(112, 'completed', [], { ref: 'old', repo: 'fork/r' }, 'success', 40),
	],
	[sha('4')]: [lintRun(113, 'completed', [], { ref: 'stale', repo: 'fork/r' }, 'success', 40)],
	[sha('3')]: [lintRun(114, 'completed', [14])],
};

describe('design-docs-recheck.yml', function () {
	let dir;
	beforeEach(function () {
		if (!hasJq) this.skip();
		dir = mkdtempSync(join(tmpdir(), 'design-docs-recheck-'));
		writeFileSync(join(dir, 'fixtures.json'), JSON.stringify({ pulls: PULLS, files: FILES, runs: RUNS }));
		const stub = join(dir, 'gh');
		writeFileSync(
			stub,
			`#!/bin/bash
printf '%s\\n' "$*" >> "${join(dir, 'calls')}"
jq_filter=
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --jq) jq_filter=$2; shift 2 ;;
    --paginate|--silent) shift ;;
    -X) method=$2; shift 2 ;;
    *) args+=("$1"); shift ;;
  esac
done
endpoint=\${args[1]}
if [ "$method" = POST ]; then
  [ "\${FAIL_RERUN:-}" = "\${endpoint}" ] && exit 1
  exit 0
fi
[ -n "\${FAIL_GET:-}" ] && [[ "\$endpoint" == "\$FAIL_GET"* ]] && exit 1
case "$endpoint" in
  repos/o/r/pulls\\?*) body=$(jq -c '.pulls' "${join(dir, 'fixtures.json')}") ;;
  repos/o/r/pulls/*/files\\?*) n=\${endpoint#repos/o/r/pulls/}; n=\${n%%/*}; body=$(jq -c --arg n "$n" '[.files[$n][] | if type == "string" then {filename: .} else . end]' "${join(dir, 'fixtures.json')}") ;;
  repos/o/r/actions/workflows/lint-code.yaml/runs\\?*) sha=\${endpoint#*head_sha=}; sha=\${sha%%&*}; body=$(jq -c --arg sha "$sha" '{workflow_runs: .runs[$sha]}' "${join(dir, 'fixtures.json')}") ;;
  *) echo "unexpected $endpoint" >&2; exit 1 ;;
esac
if [ -n "$jq_filter" ]; then printf '%s' "$body" | jq -r "$jq_filter"; else printf '%s\\n' "$body"; fi
`
		);
		chmodSync(stub, 0o755);
	});
	afterEach(function () {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	const recheck = (env = {}) =>
		spawnSync('bash', [SCRIPT], {
			env: {
				PATH: `${dir}${delimiter}${process.env.PATH}`,
				GH_REPO: 'o/r',
				BRANCH: 'main',
				...env,
			},
			encoding: 'utf8',
			timeout: 60_000,
		});
	const reruns = () =>
		readFileSync(join(dir, 'calls'), 'utf8')
			.split('\n')
			.filter((line) => line.startsWith('api -X POST'))
			.map((line) => line.match(/runs\/(\d+)\/rerun/)[1]);

	it('runs on pushes to main and release lines that change a design-doc file, and by hand', function () {
		assert.deepStrictEqual(workflow.on.push.branches, ['main', 'v[0-9]+.[0-9]+', 'release_*']);
		assert.deepStrictEqual(workflow.on.push.paths, [
			'**/DESIGN.md',
			'**/MAP.md',
			'build-tools/design-docs-ceilings.json',
		]);
		assert.ok('workflow_dispatch' in workflow.on);
		assert.deepStrictEqual(workflow.permissions, { 'actions': 'write', 'contents': 'read', 'pull-requests': 'read' });
		const step = workflow.jobs.rerun.steps.at(-1);
		assert.strictEqual(step.env.BRANCH, '${{ github.ref_name }}');
		assert.strictEqual(step.run, 'bash .github/scripts/rerun-design-docs-lint.sh');
	});

	it("re-runs each open pull request's own finished Lint run when it changes a design-doc file, and no other", function () {
		const result = recheck();
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(reruns(), ['101', '105', '106', '107', '108', '209', '109', '212', '114']);
		assert.match(result.stdout, /^#1: re-ran Lint run 101$/m);
		assert.match(
			result.stdout,
			/^#3: no Lint run to re-run for cccccccccc \(none finished, or all older than 30 days\), skipped$/m
		);
		assert.match(result.stdout, /^#4: no Lint run to re-run for dddddddddd /m);
		assert.match(result.stdout, /^#6: re-ran Lint run 106$/m, 'not the run of #60, which shares its head commit');
		assert.match(
			result.stdout,
			/^#7: re-ran Lint run 107$/m,
			'a run that lists no pull request, as a fork pull request does'
		);
		assert.match(result.stdout, /^#9: re-ran Lint run 209$/m, 'every fork run that matches, whichever base');
		assert.match(result.stdout, /^#9: re-ran Lint run 109$/m);
		assert.doesNotMatch(result.stdout, /#2/);
		assert.match(result.stdout, /^#11: no Lint run to re-run for 6666666666 /m, 'a newer run still going');
		assert.match(result.stdout, /^#12: re-ran Lint run 212$/m);
		assert.doesNotMatch(result.stdout, /112/, 'a run past the 30-day window is never requested');
		assert.match(result.stdout, /^#13: no Lint run to re-run for 4444444444 /m);
		assert.match(result.stdout, /^#14: re-ran Lint run 114$/m, 'a rename away from a design-doc name');
	});

	it('warns, carries on and exits 1 when a run cannot be re-run', function () {
		const result = recheck({ FAIL_RERUN: 'repos/o/r/actions/runs/101/rerun' });
		assert.strictEqual(result.status, 1, result.stderr);
		assert.match(result.stdout, /^::warning::#1: GitHub refused to re-run Lint run 101; run this workflow again$/m);
		assert.deepStrictEqual(reruns(), ['101', '105', '106', '107', '108', '209', '109', '212', '114']);
	});

	it('warns, carries on and exits 1 when one pull request cannot be looked up', function () {
		for (const [failing, warning] of [
			['repos/o/r/pulls/1/files', /^::warning::#1: could not list its files$/m],
			[
				'repos/o/r/actions/workflows/lint-code.yaml/runs?event=pull_request&head_sha=aaaaaaaaaa',
				/^::warning::#1: could not list its Lint runs$/m,
			],
		]) {
			rmSync(join(dir, 'calls'), { force: true });
			const result = recheck({ FAIL_GET: failing });
			assert.strictEqual(result.status, 1, result.stderr);
			assert.match(result.stdout, warning);
			assert.deepStrictEqual(reruns(), ['105', '106', '107', '108', '209', '109', '212', '114']);
		}
	});
});
