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

// Pull requests into main: #1 changes a note, #2 only code, #3 the ceilings file with no finished run, #4 a map whose run is
// still going, #5 a note on a second page of files.
const PULLS = [
	{ number: 1, head: { sha: 'a1'.repeat(20) } },
	{ number: 2, head: { sha: 'b2'.repeat(20) } },
	{ number: 3, head: { sha: 'c3'.repeat(20) } },
	{ number: 4, head: { sha: 'd4'.repeat(20) } },
	{ number: 5, head: { sha: 'e5'.repeat(20) } },
];
const FILES = {
	1: ['resources/Table.ts', 'resources/DESIGN.md'],
	2: ['resources/Table.ts', 'docs/DESIGN.md.md', 'prefix-DESIGN.md'],
	3: ['build-tools/design-docs-ceilings.json'],
	4: ['server/MAP.md'],
	5: ['a.ts', 'DESIGN.md'],
};
const RUNS = {
	[PULLS[0].head.sha]: [{ id: 101, status: 'completed' }],
	[PULLS[1].head.sha]: [{ id: 102, status: 'completed' }],
	[PULLS[2].head.sha]: [],
	[PULLS[3].head.sha]: [{ id: 104, status: 'in_progress' }],
	[PULLS[4].head.sha]: [{ id: 105, status: 'completed' }],
};

describe('design-docs-recheck.yml', function () {
	let dir;
	beforeEach(function () {
		if (!hasJq) this.skip();
		dir = mkdtempSync(join(tmpdir(), 'design-docs-recheck-'));
		writeFileSync(join(dir, 'fixtures.json'), JSON.stringify({ pulls: PULLS, files: FILES, runs: RUNS }));
		// Answers each REST call from the fixture and applies the caller's --jq filter with the real jq, as gh does.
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
case "$endpoint" in
  repos/o/r/pulls\\?*) body=$(jq -c '.pulls' "${join(dir, 'fixtures.json')}") ;;
  repos/o/r/pulls/*/files\\?*) n=\${endpoint#repos/o/r/pulls/}; n=\${n%%/*}; body=$(jq -c --arg n "$n" '[.files[$n][] | {filename: .}]' "${join(dir, 'fixtures.json')}") ;;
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

	const run = (env = {}) =>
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
			.filter((line) => line.startsWith('api -X POST'));

	it('triggers on a push to main that changes a design-doc file, and can be started by hand', function () {
		assert.deepStrictEqual(workflow.on.push.branches, ['main']);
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

	it('re-runs the finished Lint run of each open pull request that changes a design-doc file, and no other', function () {
		const result = run();
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(reruns(), [
			'api -X POST repos/o/r/actions/runs/101/rerun --silent',
			'api -X POST repos/o/r/actions/runs/105/rerun --silent',
		]);
		assert.match(result.stdout, /^#1: re-ran Lint run 101$/m);
		assert.match(result.stdout, /^#3: no finished Lint run for c3c3c3c3c3, skipped$/m);
		assert.match(result.stdout, /^#4: no finished Lint run for d4d4d4d4d4, skipped$/m);
		assert.match(result.stdout, /^#5: re-ran Lint run 105$/m);
		assert.doesNotMatch(result.stdout, /#2/);
	});

	it('warns and carries on when a run cannot be re-run', function () {
		const result = run({ FAIL_RERUN: 'repos/o/r/actions/runs/101/rerun' });
		assert.strictEqual(result.status, 0, result.stderr);
		assert.match(result.stdout, /^::warning::#1: could not re-run Lint run 101$/m);
		assert.match(result.stdout, /^#5: re-ran Lint run 105$/m);
	});
});
