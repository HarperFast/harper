import assert from 'node:assert';
import test from 'node:test';

import { ADVISORY_LATE_LEGS, COVERAGE_LEGS, coverageFooterProblem, evaluateCiCoverage } from './evaluateCiCoverage.mjs';
import { evaluateFramingVerdict, parseFramingPaths } from './evaluateFramingVerdict.mjs';

const HEAD = 'abcdef1234567890abcdef1234567890abcdef12';
const AI_MARK = '\n\n\u{1F916} Generated with [Claude Code](https://claude.com/claude-code)';
const base = (over = {}) => ({
	user: { login: 'someone', type: 'User' },
	author_association: 'MEMBER',
	body: 'plain description',
	additions: 40,
	deletions: 12,
	draft: false,
	changed_files: 3,
	head: { sha: HEAD },
	...over,
});
const pr = (over = {}) => {
	const built = base(over);
	return { ...built, body: `${built.body}${AI_MARK}` };
};
const human = base; // the same PR without a generator signature
// Enforcement counts the receipt-derived footer only; prose is reported, never enforced.
const covered = (ran, authored = 'claude') =>
	`<sub>Review-Coverage: authored=${authored}; ran=${ran}; rounds=1 @ ${HEAD.slice(0, 12)}</sub>`;
const framingFiles = (paths, complete = true) => ({
	version: 1,
	complete,
	files: paths.map((path) => ({ path, patchAvailable: true, ranges: { L: [], R: [[1, 1]] } })),
});
const framingOptions = (over = {}) => ({
	mode: 'enforce',
	paths: ['resources/Table.ts', 'replication/**'],
	prFiles: framingFiles(['resources/Table.ts']),
	...over,
});

test('framing fails a governed protected-path PR without a verdict', () => {
	const result = evaluateFramingVerdict(human(), framingOptions());
	assert.strictEqual(result.pass, false);
	assert.strictEqual(result.compliant, false);
	assert.match(result.detail, /resources\/Table\.ts requires Framing-Verdict/);
});

test('framing accepts chosen-approach-sound on a protected path', () => {
	for (const field of [
		'Framing-Verdict: chosen-approach-sound',
		'Framing-Verdict: chosen-approach-sound (a1b2c3d4e5f6)',
		'Framing-Verdict: chosen-approach-sound (round roll-up)',
		'<sub>Framing-Verdict: chosen-approach-sound</sub>',
		'framing-verdict: CHOSEN-APPROACH-SOUND',
	]) {
		const result = evaluateFramingVerdict(human({ body: `Summary\n\n${field}` }), framingOptions());
		assert.strictEqual(result.pass, true, field);
		assert.strictEqual(result.compliant, true, field);
	}
	for (const field of [
		'Framing-Verdict: chosen-approach-sound is expected',
		'Framing-Verdict: chosen-approach-sound (not-a-nonce)',
	])
		assert.strictEqual(evaluateFramingVerdict(human({ body: field }), framingOptions()).pass, false, field);
});

test('framing accepts a non-clearing verdict only with the reviewer section', () => {
	for (const verdict of ['better-alternative-exists', 'option-set-too-narrow']) {
		const missing = evaluateFramingVerdict(human({ body: `Framing-Verdict: ${verdict}` }), framingOptions());
		assert.strictEqual(missing.pass, false, `${verdict} must not pass alone`);
		assert.match(missing.detail, /without an explanation in ## For the human reviewer/);
		const recorded = evaluateFramingVerdict(
			human({ body: `## For the human reviewer\n\nDecision recorded.\n\nFraming-Verdict: ${verdict}` }),
			framingOptions()
		);
		assert.strictEqual(recorded.pass, true, `${verdict} must pass with the reviewer section`);
		for (const body of [
			`## For the human reviewer\n\nFraming-Verdict: ${verdict}`,
			`## For the human reviewer\n\n# Verification\n\nExecuted evidence.\n\nFraming-Verdict: ${verdict}`,
		])
			assert.strictEqual(
				evaluateFramingVerdict(human({ body }), framingOptions()).pass,
				false,
				`${verdict} needs an explanation in its reviewer section`
			);
		const footer = evaluateFramingVerdict(
			human({
				body: `## For the human reviewer\n\nDecision recorded.\n\n## Verification\n\nExecuted evidence.\n\n<sub>Framing-Verdict: ${verdict} (round roll-up)</sub>`,
			}),
			framingOptions()
		);
		assert.strictEqual(footer.pass, true, `${verdict} may be materialized as a footer`);
	}
});

test('framing accepts a non-clearing verdict explained in Alternatives or a Your call line', () => {
	for (const verdict of ['better-alternative-exists', 'option-set-too-narrow']) {
		for (const body of [
			`## ⚖️ Alternatives\n\nWeighed a lock-free queue; kept the mutex.\n\nFraming-Verdict: ${verdict}`,
			`## ⚖ Alternatives\n\nWeighed a lock-free queue; kept the mutex.\n\n<sub>Framing-Verdict: ${verdict}</sub>`,
			`## ⊙ Problem\n\n> ❓ **Your call:** Is a queue acceptable here?\n\nFraming-Verdict: ${verdict}`,
		]) {
			const result = evaluateFramingVerdict(human({ body }), framingOptions());
			assert.strictEqual(result.pass, true, body);
			assert.strictEqual(result.compliant, true, body);
		}
		for (const body of [
			`## ⚖️ Alternatives\n\nFraming-Verdict: ${verdict}`,
			`## ⚖️ Alternatives\n\n## ✅ Verification\n\nExecuted evidence.\n\nFraming-Verdict: ${verdict}`,
			`> ❓ **Your call:**\n\nFraming-Verdict: ${verdict}`,
			`\`\`\`text\n> ❓ **Your call:** hidden in a fence\n\`\`\`\n\nFraming-Verdict: ${verdict}`,
			`~~~text\n> ❓ **Your call:** hidden in a fence\n~~~\n\nFraming-Verdict: ${verdict}`,
			`<!--\n> ❓ **Your call:** hidden in a comment\n-->\n\nFraming-Verdict: ${verdict}`,
		])
			assert.strictEqual(evaluateFramingVerdict(human({ body }), framingOptions()).pass, false, body);
	}
});

test('framing does not require a verdict when no configured path changed', () => {
	for (const path of ['README.md', 'unitTests/resources/table.test.js', '.github/workflows/test.yml']) {
		const result = evaluateFramingVerdict(human({ body: '' }), framingOptions({ prFiles: framingFiles([path]) }));
		assert.strictEqual(result.pass, true, `${path} must not require a verdict`);
		assert.strictEqual(result.compliant, true);
		assert.match(result.detail, /no framing-required path changed/);
	}
});

test('framing path parsing supports exact paths and directory prefixes only', () => {
	assert.deepStrictEqual(parseFramingPaths('resources/Table.ts\nreplication/**\nresources/Table.ts\n'), [
		'resources/Table.ts',
		'replication/**',
	]);
	assert.deepStrictEqual(parseFramingPaths('app/[slug]/route.ts'), ['app/[slug]/route.ts']);
	for (const path of ['/resources/Table.ts', '../Table.ts', 'resources/*.ts', './resources/Table.ts'])
		assert.throws(() => parseFramingPaths(path), /invalid framing path/);
	const nested = evaluateFramingVerdict(
		human({ body: 'Framing-Verdict: chosen-approach-sound' }),
		framingOptions({ prFiles: framingFiles(['replication/protocol/session.ts']) })
	);
	assert.strictEqual(nested.pass, true);
});

test('framing matches a renamed path and fails closed on incomplete evidence', () => {
	const renamed = framingFiles(['docs/Table.md']);
	renamed.files[0].previousPath = 'resources/Table.ts';
	assert.strictEqual(evaluateFramingVerdict(human(), framingOptions({ prFiles: renamed })).pass, false);

	const incomplete = evaluateFramingVerdict(human(), framingOptions({ prFiles: framingFiles(['README.md'], false) }));
	assert.strictEqual(incomplete.pass, false);
	assert.match(incomplete.detail, /evidence is incomplete/);
	const incompleteMatch = evaluateFramingVerdict(
		human({ body: 'Framing-Verdict: chosen-approach-sound' }),
		framingOptions({ prFiles: framingFiles(['resources/Table.ts'], false) })
	);
	assert.strictEqual(incompleteMatch.pass, true, 'a known governed match does not need the rest of the file list');
	assert.strictEqual(
		evaluateFramingVerdict(human(), framingOptions({ mode: 'report', prFiles: null })).pass,
		true,
		'report mode diagnoses missing evidence without going red'
	);
});

test('framing is report-only for drafts, bots, and external contributors, but not trivial member edits', () => {
	for (const over of [
		{ draft: true },
		{ user: { login: 'agent[bot]', type: 'Bot' } },
		{ author_association: 'CONTRIBUTOR' },
	]) {
		const result = evaluateFramingVerdict(human(over), framingOptions());
		assert.strictEqual(result.pass, true);
		assert.ok(result.exempt);
	}
	const trivial = evaluateFramingVerdict(human({ additions: 1, deletions: 0 }), framingOptions());
	assert.strictEqual(trivial.pass, false);
});

test('framing fields in examples do not satisfy the receipt', () => {
	for (const body of [
		'```\nFraming-Verdict: chosen-approach-sound\n```',
		'Example:\n\n    Framing-Verdict: chosen-approach-sound',
		'> Framing-Verdict: chosen-approach-sound',
		'<!-- Framing-Verdict: chosen-approach-sound -->',
		'`Framing-Verdict: chosen-approach-sound`',
	])
		assert.strictEqual(evaluateFramingVerdict(human({ body }), framingOptions()).pass, false);
});

test('report mode is always green, but says what is missing', () => {
	const r = evaluateCiCoverage(pr());
	assert.strictEqual(r.pass, true);
	assert.strictEqual(r.compliant, false);
	assert.match(r.summary, /0 cross-model reviews reported/);
});

test('enforce mode fails a member non-trivial PR reporting under the threshold', () => {
	assert.strictEqual(evaluateCiCoverage(pr(), { mode: 'enforce' }).pass, false);
	const one = pr({ body: covered('codex') });
	assert.strictEqual(evaluateCiCoverage(one, { mode: 'enforce' }).pass, false);
	const two = pr({ body: covered('codex,gemini') });
	const r = evaluateCiCoverage(two, { mode: 'enforce' });
	assert.strictEqual(r.pass, true);
	assert.deepStrictEqual(r.families, ['google', 'openai']);
});

test('enforce mode exempts exactly what the gate exempts, plus drafts', () => {
	for (const [label, over] of [
		['bot', { user: { login: 'renovate[bot]', type: 'Bot' } }],
		['non-member', { author_association: 'CONTRIBUTOR' }],
		['collaborator', { author_association: 'COLLABORATOR' }],
		['mannequin', { author_association: 'MANNEQUIN' }],
		['trivial', { additions: 1, deletions: 1 }],
		['draft', { draft: true }],
	]) {
		const r = evaluateCiCoverage(pr(over), { mode: 'enforce' });
		assert.strictEqual(r.pass, true, `${label} must not fail enforce mode`);
		assert.ok(r.exempt, `${label} must be reported as exempt`);
	}
});

test('invalid or missing size fields are NOT trivially exempt', () => {
	const cases = [pr(), pr({ additions: null, deletions: null }), pr({ additions: '', deletions: '' })];
	delete cases[0].additions;
	delete cases[0].deletions;
	for (const candidate of cases) {
		const r = evaluateCiCoverage(candidate, { mode: 'enforce' });
		assert.strictEqual(r.pass, false, 'invalid additions/deletions must not read as a ≤2-line change');
	}
});

test('a missing or unknown author association does not exempt the PR', () => {
	const missing = pr();
	delete missing.author_association;
	assert.strictEqual(evaluateCiCoverage(missing, { mode: 'enforce' }).pass, false);
	assert.strictEqual(evaluateCiCoverage(pr({ author_association: 'UNKNOWN' }), { mode: 'enforce' }).pass, false);
});

test('the footer note distinguishes current, stale, and absent', () => {
	const at = (sha, score = 2) => pr({ body: `x\n<sub>Human-Review-Need: ${score} @ ${sha}</sub>` });
	assert.match(evaluateCiCoverage(at(HEAD.slice(0, 12))).detail, /Human-Review-Need: 2 @ head/);
	assert.match(evaluateCiCoverage(at(HEAD.slice(0, 12).toUpperCase())).detail, /Human-Review-Need: 2 @ head/);
	assert.match(evaluateCiCoverage(at(HEAD.slice(0, 12), 12)).detail, /Need: 12 @ head/);
	assert.match(evaluateCiCoverage(at('999999999999')).detail, /footer is stale/);
	assert.match(evaluateCiCoverage(pr({ body: 'Human-Review-Need: 3' })).detail, /Need: 3 @ unpinned sha/);
	assert.match(
		evaluateCiCoverage(pr({ body: `Human-Review-Need: 2 @ 999999999999\nHuman-Review-Need: 4 @ ${HEAD.slice(0, 12)}` }))
			.detail,
		/Need: 4 @ head/
	);
	assert.match(
		evaluateCiCoverage(pr({ body: `Human-Review-Need: 1 Human-Review-Need: 2 @ ${HEAD.slice(0, 12)}` })).detail,
		/Need: 2 @ head/
	);
	assert.match(evaluateCiCoverage(pr()).detail, /no Review-Attention \(or legacy Human-Review-Need\) footer/);
	// `@` inside the detail is not the pin, and minutes are required, matching the format check.
	assert.match(
		evaluateCiCoverage(pr({ body: '<sub>Review-Attention: study ~60m (ping @admin) @ abcdef123456</sub>' })).detail,
		/Review-Attention: study ~60m (@ head|footer is STALE)/
	);
	assert.match(evaluateCiCoverage(pr({ body: '<sub>Review-Attention: skim</sub>' })).detail, /no Review-Attention/);
});

test('the footer note reads Review-Attention first and names the field it found', () => {
	const at = (sha, value = 'read ~30m') => pr({ body: `x\n<sub>Review-Attention: ${value} @ ${sha}</sub>` });
	assert.match(evaluateCiCoverage(at(HEAD.slice(0, 12))).detail, /Review-Attention: read ~30m @ head/);
	assert.match(
		evaluateCiCoverage(at(HEAD.slice(0, 12), 'deep ~150m (critical: a.cpp +1; decisions: a, b)')).detail,
		/Review-Attention: deep ~150m @ head/
	);
	assert.match(evaluateCiCoverage(at('999999999999')).detail, /Review-Attention footer is stale/);
	assert.match(
		evaluateCiCoverage(pr({ body: '<sub>Review-Attention: skim ~5m</sub>' })).detail,
		/skim ~5m @ unpinned sha/
	);
	assert.match(
		evaluateCiCoverage(
			pr({
				body: `<sub>Human-Review-Need: 3 @ ${HEAD.slice(0, 12)}</sub>\n<sub>Review-Attention: study ~60m @ 999999999999</sub>`,
			})
		).detail,
		/Review-Attention footer is stale/
	);
});

test('prose coverage is reported but never enforceable', () => {
	const prose = pr({ body: '## Review coverage\n- Codex: clean\n- Gemini: clean' });
	assert.strictEqual(evaluateCiCoverage(prose).count, 2, 'still counted in the report');
	const enforced = evaluateCiCoverage(prose, { mode: 'enforce' });
	assert.strictEqual(enforced.pass, false);
	assert.match(enforced.detail, /coverage is prose-only/);
});

test('a fenced example of a coverage section cannot satisfy the gate', () => {
	// A PR documenting this convention was counting its own example as two families.
	const body = [
		'Documenting the field:',
		'',
		'```',
		'## Review coverage',
		'- Codex: clean',
		'- Gemini: clean',
		'```',
		'',
		covered('codex'),
	].join('\n');
	const r = evaluateCiCoverage(pr({ body }), { mode: 'enforce' });
	assert.strictEqual(r.count, 1, 'the fenced example contributes nothing');
	assert.strictEqual(r.pass, false);
});

test('required is tunable', () => {
	const one = pr({ body: covered('codex') });
	assert.strictEqual(evaluateCiCoverage(one, { mode: 'enforce', required: 1 }).pass, true);
	const two = pr({ body: covered('codex,gemini') });
	const result = evaluateCiCoverage(two, { mode: 'enforce', required: 3 });
	assert.strictEqual(result.pass, false);
	assert.match(result.summary, /^2 cross-model reviews reported .*policy asks for 3$/);
});

test('enforcement targets AI-authored PRs, detected by field or by generator signature', () => {
	assert.strictEqual(evaluateCiCoverage(human(), { mode: 'enforce' }).pass, true, 'a human PR is reported, not gated');
	assert.match(evaluateCiCoverage(human(), { mode: 'enforce' }).exempt, /not AI-authored/);
	for (const body of [
		'x\n\n\u{1F916} Generated with [Claude Code](https://claude.com/claude-code)',
		'x\n\nGenerated by Codex',
		'x\n<sub>Review-Coverage: authored=claude; ran=none; rounds=1 @ abcdef123456</sub>',
		'x\nComplexity: medium',
		'x\n<sub>Human-Review-Need: 3 @ abcdef123456</sub>',
		'x\n<sub>Review-Attention: read ~30m @ abcdef123456</sub>',
	]) {
		const r = evaluateCiCoverage(human({ body }), { mode: 'enforce' });
		assert.strictEqual(r.aiAuthored, true, `should read as AI-authored: ${body}`);
		assert.strictEqual(r.pass, false, `should be gated: ${body}`);
	}
});

test('a fenced example of the markers does not make a PR AI-authored', () => {
	const body = ['Documenting the footer:', '', '```', 'Complexity: easy', 'Generated with Claude Code', '```'].join(
		'\n'
	);
	assert.strictEqual(evaluateCiCoverage(human({ body }), { mode: 'enforce' }).aiAuthored, false);
});

test('Complexity: easy waives the second leg on a small diff, but only with one leg reported', () => {
	const easy = (over) => pr({ body: `${covered('codex')}\n\nComplexity: easy`, ...over });
	const waived = evaluateCiCoverage(easy(), { mode: 'enforce' });
	assert.strictEqual(waived.pass, true);
	assert.match(waived.exempt, /Complexity: easy on a 52-line diff/);

	const none = pr({ body: 'no reviews at all\n\nComplexity: easy' });
	assert.strictEqual(
		evaluateCiCoverage(none, { mode: 'enforce' }).pass,
		false,
		'zero legs is not a narrow diff, it is no review'
	);
});

test('the easy waiver is refused when the diff contradicts the claim', () => {
	const big = pr({ body: `${covered('codex')}\n\nComplexity: easy`, additions: 800, deletions: 35 });
	const r = evaluateCiCoverage(big, { mode: 'enforce' });
	assert.strictEqual(r.pass, false);
	assert.match(r.detail, /does not waive here — 835 changed lines exceeds 150/);

	const wide = pr({ body: `${covered('codex')}\n\nComplexity: easy`, changed_files: 40 });
	assert.strictEqual(evaluateCiCoverage(wide, { mode: 'enforce' }).pass, false);

	const unsized = pr({
		body: `${covered('codex')}\n\nComplexity: easy`,
		additions: null,
		deletions: null,
	});
	assert.strictEqual(
		evaluateCiCoverage(unsized, { mode: 'enforce' }).pass,
		false,
		'an unmeasurable diff cannot corroborate easy'
	);
});

test('the manifest defaults match the evaluator constants', () => {
	const manifest = readFileSync(fileURLToPath(new URL('./action.yml', import.meta.url)), 'utf8');
	assert.match(manifest, new RegExp(`easy_max_lines:[\\s\\S]*?default: '${EASY_MAX_LINES}'`));
	assert.match(manifest, new RegExp(`easy_max_files:[\\s\\S]*?default: '${EASY_MAX_FILES}'`));
});

test('two live footers are both scored on the last one', () => {
	const stale = pr({
		body: [covered('codex,gemini'), '', 'Re-reviewed after the fix.', '', covered('codex')].join('\n'),
	});
	const staleResult = evaluateCiCoverage(stale, { mode: 'enforce' });
	assert.strictEqual(staleResult.count, 1, 'the later footer is the PR"s coverage');
	assert.strictEqual(staleResult.pass, false);
	assert.match(staleResult.summary, /policy asks for 2/);

	const fixed = pr({
		body: [covered('codex'), '', 'Re-reviewed after the fix.', '', covered('codex,gemini')].join('\n'),
	});
	const fixedResult = evaluateCiCoverage(fixed, { mode: 'enforce' });
	assert.strictEqual(fixedResult.count, 2);
	assert.strictEqual(fixedResult.pass, true);
});

test('a footer that names no authoring family cannot be counted', () => {
	// Without `authored=` the parser cannot exclude the authoring model, so `ran=claude,codex`
	// on a Claude-authored PR would score two outside families.
	const missing = '<sub>Review-Coverage: ran=claude,codex; rounds=1 @ abcdef123456</sub>\nComplexity: medium';
	const r = evaluateCiCoverage(pr({ body: missing }), { mode: 'enforce' });
	assert.strictEqual(r.pass, false);
	assert.match(r.detail, /has no `authored=` segment/);
	// The helper's own fallback when no round recorded an author: well-formed, still not countable.
	const unknown = '<sub>Review-Coverage: authored=unknown; ran=claude,codex; rounds=1 @ abcdef123456</sub>';
	const u = evaluateCiCoverage(pr({ body: unknown }), { mode: 'enforce' });
	assert.strictEqual(u.pass, false);
	assert.match(u.detail, /names no `authored=` family/);
});

const PIN = HEAD.slice(0, 12);
// Each shape formatReviewCoverage in skills-internal prepush-policy.mjs emits.
const CURRENT_HELPER_FOOTER = `<sub>Review-Coverage: authored=codex; ran=cursor-composer,claude,cursor-grok; late=cursor-grok:adjudicated; adjudicated=domain,domain(claude); blocked=gemini(auth); declined=muse; rounds=10; full=5 @ ${PIN}</sub>`;
const HELPER_FOOTERS = [
	CURRENT_HELPER_FOOTER,
	`<sub>Review-Coverage: authored=claude; ran=none; rounds=1 @ ${PIN}</sub>`,
	`Review-Coverage: authored=unknown; ran=none; rounds=1 @ ${PIN}`,
	`<sub>Review-Coverage: authored=claude; ran=codex,gemini; declined=cursor-grok,cursor-composer,domain; rounds=2 @ ${PIN}</sub>`,
	`<sub>Review-Coverage: authored=claude; ran=gemini,cursor-kimi,codex; adjudicated=domain; declined=cursor-grok,cursor-composer,cursor-muse; rounds=4; full=2 @ ${PIN}</sub>`,
	`<sub>Review-Coverage: authored=codex; ran=claude(fallback),gemini; adjudicated=domain; blocked=cursor-grok(auth),domain(exit--1),conformance(no-linter); rounds=3; full=1 @ ${PIN}</sub>`,
	`Review-Coverage: authored=claude; ran=codex,cursor-grok,cursor-composer; blocked=claude(fallback)(out-of-budget); declined=gemini; rounds=12; full=12 @ ${PIN}`,
	`  <sub>Review-Coverage: authored=codex; ran=claude,cursor-muse; rounds=1 @ ${PIN}</sub>  `,
	`<sub>Review-Coverage: authored=claude; ran=gemini,codex,cursor-composer; adjudicated=domain; blocked=cursor-grok(failed); declined=cursor-kimi,cursor-muse,muse; rounds=2; full=1 @ ${PIN}</sub>`,
	`<sub>Review-Coverage: authored=claude; ran=codex,muse; adjudicated=domain; rounds=1; full=1 @ ${PIN}</sub>`,
	`<sub>Review-Coverage: authored=codex; ran=claude,gemini; adjudicated=domain; blocked=muse(auth); rounds=1 @ ${PIN}</sub>`,
	`<sub>Review-Coverage: authored=gemini; ran=codex,cursor-composer; adjudicated=domain; declined=muse; rounds=1 @ ${PIN}</sub>`,
	`<sub>Review-Coverage: authored=claude; ran=codex,gemini,cursor-composer,cursor-grok; late=cursor-grok:adjudicated; adjudicated=domain; rounds=3; full=2 @ ${PIN}</sub>`,
	`<sub>Review-Coverage: authored=claude; ran=codex,gemini; late=cursor-grok:timeout; adjudicated=domain; blocked=cursor-grok(timeout); rounds=2; full=1 @ ${PIN}</sub>`,
	`Review-Coverage: authored=claude; ran=cursor-composer,codex,cursor-grok,gemini; late=cursor-grok:adjudicated,gemini-carbon:timeout; adjudicated=domain; declined=muse; rounds=36; full=12 @ ${PIN}`,
	`<sub>Review-Coverage: authored=claude; ran=codex,gemini,gemini-carbon; late=gemini-carbon:adjudicated; adjudicated=domain; rounds=2; full=1 @ ${PIN}</sub>`,
];

test('every helper-shaped Review-Coverage footer is enforceable', () => {
	for (const footer of HELPER_FOOTERS) assert.strictEqual(coverageFooterProblem(footer), '', footer);
	for (const footer of HELPER_FOOTERS.filter((line) => !line.includes('ran=none'))) {
		const r = evaluateCiCoverage(pr({ body: `Summary\r\n\r\n${footer}\r\n` }), { mode: 'enforce' });
		assert.strictEqual(r.pass, true, footer);
		assert.doesNotMatch(r.detail, /counts 0 toward enforcement/, footer);
	}
});

const QUALIFIED_ADJUDICATORS = ['domain(claude)', 'domain(codex)', 'domain,domain(claude),domain(codex)'];
const adjudicatedFooter = (adjudicated, ran = 'claude,gemini', extra = '') =>
	`<sub>Review-Coverage: authored=codex; ran=${ran}; adjudicated=${adjudicated}; ${extra}rounds=3; full=1 @ ${PIN}</sub>`;

test('qualified helper adjudicators preserve outside-family enforcement without adding coverage', () => {
	for (const adjudicated of QUALIFIED_ADJUDICATORS) {
		const footer = adjudicatedFooter(adjudicated);
		assert.strictEqual(coverageFooterProblem(footer), '', footer);
		const result = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
		assert.strictEqual(result.pass, true, footer);
		assert.strictEqual(result.count, 2, footer);
		assert.deepStrictEqual(result.families, ['anthropic', 'google'], footer);

		const short = evaluateCiCoverage(pr({ body: adjudicatedFooter(adjudicated, 'claude,codex') }), {
			mode: 'enforce',
		});
		assert.strictEqual(short.pass, false, 'adjudication and the author family cannot satisfy the floor');
		assert.strictEqual(short.count, 1);
		assert.deepStrictEqual(short.families, ['anthropic']);
	}
});

test('current helper history is enforceable through evaluation and the CLI', () => {
	assert.strictEqual(coverageFooterProblem(CURRENT_HELPER_FOOTER), '');
	const result = evaluateCiCoverage(pr({ body: CURRENT_HELPER_FOOTER }), { mode: 'enforce' });
	assert.strictEqual(result.pass, true);
	assert.strictEqual(result.count, 3);
	assert.deepStrictEqual(result.families, ['anthropic', 'cursor', 'xai']);
	const cli = runResult({ pull_request: pr({ body: CURRENT_HELPER_FOOTER }) }, '--mode', 'enforce');
	assert.strictEqual(cli.status, 0, cli.stderr);
	assert.doesNotMatch(cli.stderr, /::error::/);
});

test('an opposite-family adjudicator does not supplement a single outside review', () => {
	const footer = `<sub>Review-Coverage: authored=claude; ran=gemini; adjudicated=domain(codex); rounds=1 @ ${PIN}</sub>`;
	assert.strictEqual(coverageFooterProblem(footer), '');
	const result = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
	assert.strictEqual(result.pass, false);
	assert.strictEqual(result.count, 1);
	assert.deepStrictEqual(result.families, ['google']);
});

test('qualified adjudication rejects unknown providers, repeated labels and execution as an outside leg', () => {
	for (const adjudicated of [
		'domain(gemini)',
		'domain(unknown)',
		'domain(claude),domain(claude)',
		'domain(Claude)',
		'domain()',
		'domain(claude)(x)',
		'domain (claude)',
		'codex',
	]) {
		const footer = adjudicatedFooter(adjudicated);
		assert.notStrictEqual(coverageFooterProblem(footer), '', footer);
		assert.strictEqual(evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' }).pass, false, footer);
	}
	for (const domain of ['domain', 'domain(claude)', 'domain(codex)']) {
		const footer = adjudicatedFooter('domain(claude)', `claude,gemini,${domain}`);
		assert.notStrictEqual(coverageFooterProblem(footer), '', footer);
		assert.strictEqual(evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' }).pass, false, footer);
	}
});

test('a completed qualified adjudicator clears historical blocked domain evidence', () => {
	for (const adjudicated of QUALIFIED_ADJUDICATORS) {
		const footer = adjudicatedFooter(adjudicated, 'claude,gemini', 'blocked=domain(timeout); ');
		const result = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
		assert.strictEqual(result.pass, true, footer);
		assert.strictEqual(result.adjudicatorBlocked, '', footer);
		assert.strictEqual(result.count, 2);
	}
});

// The family each leg counts as in the helper's own floor (REVIEW_LEGS in skills-internal
// prepush-policy.mjs, where `codex` and `claude` resolve to themselves).
const HELPER_LEG_FAMILY = new Map([
	['codex', 'codex'],
	['codex2', 'codex'],
	['claude', 'claude'],
	['claude(fallback)', 'claude'],
	['gemini', 'gemini'],
	['gemini2', 'gemini'],
	['cursor-grok', 'grok'],
	['cursor-composer', 'composer'],
	['cursor-kimi', 'kimi'],
	['cursor-muse', 'muse'],
	['muse', 'muse'],
	['gemini-carbon', 'gemini'],
]);

// Update with the helper (skills-internal skills/cross-model-review/bin, as of f58f2339e): REVIEW_LEGS in
// prepush-policy.mjs and the `advisory` entries of LATE_LEG_KINDS in prepush-late-legs.mjs.
const HELPER_ADVISORY_LATE_LEGS = ['gemini-carbon'];

test("the advisory leg list is the helper's", () => {
	assert.deepStrictEqual([...ADVISORY_LATE_LEGS].sort(), [...HELPER_ADVISORY_LATE_LEGS].sort());
});

test('every leg the grammar accepts scores the families the helper counts', () => {
	assert.deepStrictEqual([...COVERAGE_LEGS].sort(), [...HELPER_LEG_FAMILY.keys()].sort());
	for (const authored of ['claude', 'codex', 'gemini']) {
		const outside = [...COVERAGE_LEGS].filter((leg) => HELPER_LEG_FAMILY.get(leg) !== authored);
		for (const first of outside) {
			for (const second of outside) {
				const ran = first === second ? first : `${first},${second}`;
				const r = evaluateCiCoverage(pr({ body: covered(ran, authored) }), { mode: 'enforce' });
				const expected = new Set([first, second].map((leg) => HELPER_LEG_FAMILY.get(leg))).size;
				assert.strictEqual(r.count, expected, `authored=${authored}; ran=${ran}`);
				assert.strictEqual(r.pass, expected >= 2, `authored=${authored}; ran=${ran}`);
				assert.doesNotMatch(r.detail, /counts 0 toward enforcement/, `authored=${authored}; ran=${ran}`);
			}
		}
	}
});

const carbonFooter = (rest, ran = 'codex,gemini') =>
	`<sub>Review-Coverage: authored=claude; ran=${ran}; ${rest}rounds=2 @ ${PIN}</sub>`;

test('the helper footer naming a timed-out advisory late leg is enforceable', () => {
	const footer =
		'Review-Coverage: authored=claude; ran=cursor-composer,codex,cursor-grok,gemini; late=cursor-grok:adjudicated,gemini-carbon:timeout; adjudicated=domain; declined=muse; rounds=36; full=12 @ 7d5ec5a90d11';
	assert.strictEqual(coverageFooterProblem(footer), '');
	const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
	assert.strictEqual(r.pass, true);
	assert.strictEqual(r.compliant, true);
	assert.strictEqual(r.count, 4);
	assert.deepStrictEqual(r.pendingLegs, []);
});

test('an advisory late leg never holds a ready PR, whichever way the footer names it pending', () => {
	for (const leg of HELPER_ADVISORY_LATE_LEGS) {
		for (const footer of [
			carbonFooter(`late=${leg}:pending; adjudicated=domain; `),
			carbonFooter(`late=cursor-grok:adjudicated,${leg}:pending; adjudicated=domain; `),
		]) {
			assert.strictEqual(coverageFooterProblem(footer), '', footer);
			const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
			assert.strictEqual(r.pass, true, footer);
			assert.strictEqual(r.pendingHeld, false, footer);
			assert.deepStrictEqual(r.pendingLegs, [], footer);
			assert.strictEqual(r.lateNotice, '', footer);
			assert.doesNotMatch(r.detail, /still pending/, footer);
		}
		const held = evaluateCiCoverage(pr({ body: carbonFooter(`late=cursor-grok:pending,${leg}:pending; `) }), {
			mode: 'enforce',
		});
		assert.strictEqual(held.pass, false);
		assert.deepStrictEqual(held.pendingLegs, ['cursor-grok']);
	}
});

test('a folded advisory leg is the Gemini family, not a second outside family', () => {
	const footer = carbonFooter('late=gemini-carbon:adjudicated; adjudicated=domain; ', 'codex,gemini,gemini-carbon');
	assert.strictEqual(coverageFooterProblem(footer), '');
	assert.strictEqual(evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' }).count, 2);
	const onlyCarbon = evaluateCiCoverage(pr({ body: carbonFooter('', 'gemini-carbon') }), { mode: 'enforce' });
	assert.strictEqual(onlyCarbon.count, 1);
	assert.strictEqual(onlyCarbon.pass, false);
	const geminiAuthored = evaluateCiCoverage(pr({ body: covered('gemini-carbon,codex', 'gemini') }), {
		mode: 'enforce',
	});
	assert.strictEqual(geminiAuthored.count, 1);
});

test('the helper writes an advisory leg only where it can: never under pending= or blocked=', () => {
	for (const leg of HELPER_ADVISORY_LATE_LEGS) {
		assert.strictEqual(coverageFooterProblem(carbonFooter(`declined=${leg}; `)), '');
		assert.match(
			coverageFooterProblem(carbonFooter(`pending=${leg}; `)),
			/names `gemini-carbon` in `pending=`, where the helper never writes it/
		);
		assert.match(
			coverageFooterProblem(carbonFooter(`blocked=${leg}(timeout); `)),
			/names `gemini-carbon` in `blocked=`, where the helper never writes it/
		);
	}
});

test('an unknown late leg is not counted and holds nothing, but its state is still checked', () => {
	assert.strictEqual(coverageFooterProblem(carbonFooter('late=gemini-argon:timeout; ')), '');
	const r = evaluateCiCoverage(pr({ body: carbonFooter('late=gemini-argon:pending; ') }), { mode: 'enforce' });
	assert.strictEqual(r.pass, true);
	assert.strictEqual(r.count, 2);
	assert.deepStrictEqual(r.pendingLegs, []);
	assert.match(r.unknownNotice, /`gemini-argon` in `late=`/);
	const running = evaluateCiCoverage(pr({ body: carbonFooter('late=gemini-argon:running; ') }), { mode: 'enforce' });
	assert.strictEqual(running.pass, false);
	assert.match(
		running.detail,
		/`late=` entry `gemini-argon:running`, whose state is not one of.*counts 0 toward enforcement/
	);
});

test('a footer the helper could not have written is reported but not enforceable, and says why', () => {
	for (const [footer, why] of [
		[
			'<sub>Review-Coverage: authored=claude @ 5d0901e86b8f; ran=codex,gemini; rounds=4 @ 5d0901e86b8f</sub>',
			/carries 2 `@` pins/,
		],
		[`<sub>Review-Coverage: authored=claude; rounds=1; ran=codex,gemini @ ${PIN}</sub>`, /has `ran=` after `rounds=`/],
		[
			`<sub>Review-Coverage: ran=codex,gemini; authored=claude; rounds=1 @ ${PIN}</sub>`,
			/has `authored=` after `ran=`/,
		],
		[
			`<sub>Review-Coverage: authored=claude; ran=codex,domain,gemini; rounds=1 @ ${PIN}</sub>`,
			/names `domain` in `ran=`, where the helper never writes it/,
		],
		['<sub>Review-Coverage: authored=claude; ran=codex,gemini; rounds=1</sub>', /no trailing ` @ <sha>` pin/],
		[`<sub>Review-Coverage: authored=claude; ran=codex,gemini; rounds=1 @ ${PIN} @ ${PIN}</sub>`, /carries 2 `@` pins/],
		[`<sub>Review-Coverage: authored=claude; ran=codex,gemini; rounds=1 @@ ${PIN}</sub>`, /carries 2 `@` pins/],
		['<sub>Review-Coverage: authored=claude; ran=codex,gemini; rounds=1 @ 8f4977716</sub>', /not a 12-character/],
		[
			`<sub>Review-Coverage: authored=claude; ran=codex,gemini; rounds=1 @ ${PIN.toUpperCase()}</sub>`,
			/not a 12-character/,
		],
		[
			`<sub>Review-Coverage: authored=claude; ran=codex,gemini; unavailable=cursor-grok; rounds=1 @ ${PIN}</sub>`,
			/segment `unavailable`/,
		],
		[
			`<sub>Review-Coverage: authored=claude; ran=codex,gemini; blocked=cursor-grok; rounds=1 @ ${PIN}</sub>`,
			/entry `cursor-grok`, not `<leg>\(<reason>\)`/,
		],
		[
			`<sub>Review-Coverage: authored=claude; ran=codex,codex,gemini; rounds=1 @ ${PIN}</sub>`,
			/repeats a leg in `ran=`/,
		],
		[
			`<sub>Review-Coverage: authored=claude; ran=codex,gemini; rounds=01 @ ${PIN}</sub>`,
			/`rounds=01`, not a positive integer/,
		],
		[`<sub>Review-Coverage: authored=claude; ran=codex,gemini @ ${PIN}</sub>`, /no `rounds=` segment/],
		[`<sub>Review-Coverage: authored=claude; ran=codex,gemini; rounds=1; rounds=2 @ ${PIN}</sub>`, /repeats `rounds=`/],
		[`<sub>Review-Coverage: authored=claude; ran=codex,gemini; rounds=1 @ ${PIN}`, /unpaired `<sub>`/],
		// Masked from the prose the footer is selected in, so the raw line must be what is checked.
		[
			`<sub>Review-Coverage: authored=claude; ran=codex,gemini; rounds=1 @ ${PIN}</sub> <!-- gemini was the bot -->`,
			/unpaired `<sub>`/,
		],
		[`<sub>Review-Coverage: authored=claude; ran=codex,gemini; rounds=1 @ ${PIN}</sub> \`edited\``, /unpaired `<sub>`/],
		[
			`<sub> Review-Coverage: authored=claude; ran=codex,gemini; rounds=1 @ ${PIN}</sub>`,
			/does not begin `Review-Coverage:`/,
		],
	]) {
		const r = evaluateCiCoverage(pr({ body: `Summary\n\n${footer}` }), { mode: 'enforce' });
		assert.strictEqual(r.pass, false, footer);
		assert.strictEqual(r.count, 2, `${footer} is still reported`);
		assert.match(r.detail, why, footer);
		assert.match(
			r.detail,
			/counts 0 toward enforcement — re-materialize it with a current `pr-body-review-need\.mjs --write`/
		);
	}
});

test('the grammar is checked on the last footer only', () => {
	const bad = `<sub>Review-Coverage: authored=claude @ ${PIN}; ran=codex,gemini; rounds=1 @ ${PIN}</sub>`;
	const good = covered('codex,gemini');
	assert.strictEqual(evaluateCiCoverage(pr({ body: `${bad}\n\n${good}` }), { mode: 'enforce' }).pass, true);
	assert.strictEqual(evaluateCiCoverage(pr({ body: `${good}\n\n${bad}` }), { mode: 'enforce' }).pass, false);
});

test('a last footer too broken to parse reports nothing rather than an earlier footer', () => {
	const r = evaluateCiCoverage(pr({ body: `${covered('codex,gemini')}\n\nReview-Coverage:` }), { mode: 'enforce' });
	assert.strictEqual(r.pass, false);
	assert.strictEqual(r.count, 0);
	assert.match(r.detail, /does not begin `Review-Coverage:`.*counts 0 toward enforcement/);
	assert.doesNotMatch(r.detail, /prose-only/);
});

test('a masked suffix cannot change the reported families', () => {
	const body = `${covered('codex')} <!-- note; ran=gemini -->`;
	const r = evaluateCiCoverage(pr({ body }), { mode: 'enforce' });
	assert.deepStrictEqual(r.families, ['openai']);
	assert.strictEqual(r.pass, false);
});

test('a malformed one-leg footer does not earn the easy waiver', () => {
	const body = `<sub>Review-Coverage: authored=claude; ran=codex; rounds=1</sub>\n\nComplexity: easy`;
	const r = evaluateCiCoverage(pr({ body }), { mode: 'enforce' });
	assert.strictEqual(r.pass, false);
	assert.strictEqual(r.exempt, '');
});

test('the last Complexity field wins, like the coverage footer', () => {
	// Round one graded easy, round two withdrew it; the waiver must not survive the withdrawal.
	const body = [
		covered('codex'),
		'Complexity: easy',
		'',
		'On review this is harder than it looked.',
		'',
		'Complexity: complicated',
	].join('\n');
	assert.strictEqual(evaluateCiCoverage(pr({ body }), { mode: 'enforce' }).pass, false);
});

test('an algorithmic complexity note does not make a PR AI-authored', () => {
	const body = 'Rewrites the index scan.\n\nComplexity: O(n log n) rather than O(n^2).';
	const r = evaluateCiCoverage(human({ body }), { mode: 'enforce' });
	assert.strictEqual(r.aiAuthored, false);
	assert.strictEqual(r.pass, true);
});

test('the easy waiver drops one leg, not all but one', () => {
	const easy = pr({ body: `${covered('codex')}\n\nComplexity: easy` });
	assert.strictEqual(evaluateCiCoverage(easy, { mode: 'enforce', required: 2 }).pass, true);
	assert.strictEqual(
		evaluateCiCoverage(easy, { mode: 'enforce', required: 3 }).pass,
		false,
		'required 3 still needs 2'
	);
	const two = pr({ body: `${covered('codex,gemini')}\n\nComplexity: easy` });
	assert.strictEqual(evaluateCiCoverage(two, { mode: 'enforce', required: 3 }).pass, true);
});

test('fences the format checker recognises are blanked here too', () => {
	for (const fence of ['~~~', '````']) {
		const body = ['Documenting:', '', fence, covered('codex,gemini'), fence].join('\n');
		const r = evaluateCiCoverage(human({ body }), { mode: 'enforce' });
		assert.strictEqual(r.aiAuthored, false, `${fence} block must not read as live`);
	}
	// CRLF is what GitHub's web editor writes.
	const crlf = ['Documenting:', '', '```', covered('codex,gemini'), '```'].join('\r\n');
	assert.strictEqual(evaluateCiCoverage(human({ body: crlf }), { mode: 'enforce' }).aiAuthored, false);
});

test('both easy caps fail closed on a missing measurement', () => {
	// An absent changed_files used to skip its clause entirely, so a 100-line, 60-file change waived.
	for (const files of [undefined, null, 0, 'many']) {
		const uncounted = pr({ body: `${covered('codex')}\n\nComplexity: easy`, changed_files: files });
		assert.strictEqual(
			evaluateCiCoverage(uncounted, { mode: 'enforce' }).pass,
			false,
			`changed_files=${files} must not waive`
		);
	}
});

test('the easy thresholds are tunable', () => {
	const big = pr({ body: `${covered('codex')}\n\nComplexity: easy`, additions: 300, deletions: 0 });
	assert.strictEqual(evaluateCiCoverage(big, { mode: 'enforce', easy: { maxLines: 400 } }).pass, true);
});

test('medium and complicated never waive', () => {
	for (const grade of ['medium', 'complicated', 'moderate']) {
		const p = pr({ body: `${covered('codex')}\n\nComplexity: ${grade}` });
		assert.strictEqual(evaluateCiCoverage(p, { mode: 'enforce' }).pass, false, `${grade} must not waive`);
	}
});

// ---- exit codes, through the real CLI entry ----

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { normalizePrFiles } from './collectPrFiles.mjs';
import { EASY_MAX_FILES, EASY_MAX_LINES } from './prExemption.mjs';

const SCRIPT = fileURLToPath(new URL('./ci-review-coverage.mjs', import.meta.url));
const COLLECTOR = fileURLToPath(new URL('./collectPrFiles.mjs', import.meta.url));
const CLEAN_ENV = { ...process.env };
delete CLEAN_ENV.GITHUB_ENV;
delete CLEAN_ENV.GITHUB_OUTPUT;
delete CLEAN_ENV.GITHUB_STEP_SUMMARY;
const runResult = (payload, ...args) => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-'));
	const file = path.join(dir, 'event.json');
	if (payload !== null) writeFileSync(file, JSON.stringify(payload));
	try {
		return spawnSync(process.execPath, [SCRIPT, '--event', file, ...args], { encoding: 'utf8', env: CLEAN_ENV });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};
const run = (payload, ...args) => runResult(payload, ...args).status ?? 1;

test('exit codes: report never reds, enforce reds on policy AND on plumbing', () => {
	const compliant = { pull_request: pr({ body: covered('codex,gemini') }) };
	const bare = { pull_request: pr() };
	assert.strictEqual(run(compliant, '--mode', 'enforce'), 0);
	assert.strictEqual(run(bare, '--mode', 'report'), 0);
	assert.strictEqual(run(bare, '--mode', 'enforce'), 1);
	assert.strictEqual(run({ nope: true }, '--mode', 'report'), 0, 'plumbing failure stays green in report mode');
	assert.strictEqual(run({ nope: true }, '--mode', 'enforce'), 1, 'enforce mode fails closed on plumbing');
	assert.strictEqual(run(bare, '--mode', 'enfroce'), 1, "a typo'd mode is loud, not silently report");
	assert.strictEqual(run(bare, '--mode', 'enforce', '--required', '0'), 0, 'zero is a valid threshold');
	const invalidReport = runResult(bare, '--mode', 'report', '--required', 'tow');
	assert.strictEqual(invalidReport.status, 0, 'report mode stays green on bad input');
	assert.match(invalidReport.stderr, /invalid required 'tow'/);
	const invalidEnforce = runResult(bare, '--mode', 'enforce', '--required', 'tow');
	assert.strictEqual(invalidEnforce.status, 1, 'enforce mode fails closed on bad input');
	assert.match(invalidEnforce.stderr, /invalid required 'tow'/);
});

test('the CLI fails enforce mode on a hand-edited footer and names the mismatch', () => {
	const valid = runResult({ pull_request: pr({ body: covered('codex,gemini') }) }, '--mode', 'enforce');
	assert.strictEqual(valid.status, 0);
	const edited = runResult(
		{
			pull_request: pr({
				body: `<sub>Review-Coverage: authored=claude @ ${PIN}; ran=codex,gemini; rounds=4 @ ${PIN}</sub>`,
			}),
		},
		'--mode',
		'enforce'
	);
	assert.strictEqual(edited.status, 1);
	assert.match(edited.stderr, /carries 2 `@` pins.*counts 0 toward enforcement/);
});

test('a pr-author-association override can promote a stale non-member payload to MEMBER', () => {
	const staleContributor = { pull_request: pr({ author_association: 'CONTRIBUTOR' }) };
	assert.strictEqual(run(staleContributor, '--mode', 'enforce'), 0, 'payload alone still exempts as non-member');
	const corrected = runResult(staleContributor, '--mode', 'enforce', '--pr-author-association', 'MEMBER');
	assert.strictEqual(corrected.status, 1, 'the override makes this a member PR subject to enforcement');
	assert.match(corrected.stdout, /author_association resolved live as MEMBER/);
});

test('a pr-author-association override cannot demote a MEMBER payload', () => {
	// Promote-only is enforced here in ci-review-coverage.mjs, not left as a property of what
	// review-coverage.yml happens to pass — a future workflow edit can't accidentally start
	// exempting real members just by handing this override a non-member value.
	const staleMember = { pull_request: pr({ author_association: 'MEMBER' }) };
	const result = runResult(staleMember, '--mode', 'enforce', '--pr-author-association', 'CONTRIBUTOR');
	assert.strictEqual(result.status, 1, 'the demotion is refused; enforcement still applies as a member');
	assert.match(result.stderr, /ignoring non-promoting live author_association 'CONTRIBUTOR'/);
});

test('an unrecognized pr-author-association override is ignored, not trusted', () => {
	const staleContributor = { pull_request: pr({ author_association: 'CONTRIBUTOR' }) };
	const result = runResult(staleContributor, '--mode', 'enforce', '--pr-author-association', 'SUPERADMIN');
	assert.strictEqual(result.status, 0, 'falls back to the payload association rather than accepting garbage');
	assert.match(result.stderr, /ignoring unrecognized live author_association 'SUPERADMIN'/);
});

test('the CLI runs through a symlinked entrypoint', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-link-'));
	const link = path.join(dir, 'ci-review-coverage.mjs');
	const file = path.join(dir, 'event.json');
	symlinkSync(SCRIPT, link);
	symlinkSync(
		fileURLToPath(new URL('./evaluateCiCoverage.mjs', import.meta.url)),
		path.join(dir, 'evaluateCiCoverage.mjs')
	);
	symlinkSync(
		fileURLToPath(new URL('./evaluateFramingVerdict.mjs', import.meta.url)),
		path.join(dir, 'evaluateFramingVerdict.mjs')
	);
	symlinkSync(
		fileURLToPath(new URL('./evaluatePrFormat.mjs', import.meta.url)),
		path.join(dir, 'evaluatePrFormat.mjs')
	);
	symlinkSync(COLLECTOR, path.join(dir, 'collectPrFiles.mjs'));
	symlinkSync(fileURLToPath(new URL('./prExemption.mjs', import.meta.url)), path.join(dir, 'prExemption.mjs'));
	symlinkSync(fileURLToPath(new URL('./prFormatLinks.mjs', import.meta.url)), path.join(dir, 'prFormatLinks.mjs'));
	symlinkSync(fileURLToPath(new URL('./reviewGate.mjs', import.meta.url)), path.join(dir, 'reviewGate.mjs'));
	writeFileSync(file, JSON.stringify({ pull_request: pr() }));
	try {
		const output = execFileSync(process.execPath, ['--preserve-symlinks-main', link, '--event', file], {
			encoding: 'utf8',
			env: CLEAN_ENV,
		});
		assert.match(output, /review-coverage \[report\]/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the JavaScript action uses a pinned runtime and receives action inputs', () => {
	const manifest = readFileSync(fileURLToPath(new URL('./action.yml', import.meta.url)), 'utf8');
	assert.match(manifest, /runs:\n\s+using: node24\n\s+main: ci-review-coverage\.mjs/);
	assert.match(manifest, /framing_mode:[\s\S]*?default: report/);
	assert.match(manifest, /framing_paths:[\s\S]*?default: ''/);
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-action-'));
	const file = path.join(dir, 'event.json');
	writeFileSync(file, JSON.stringify({ pull_request: pr({ body: covered('codex,gemini') }) }));
	try {
		const result = spawnSync(process.execPath, [SCRIPT], {
			encoding: 'utf8',
			env: {
				...CLEAN_ENV,
				GITHUB_EVENT_PATH: file,
				INPUT_MODE: 'enforce',
				INPUT_REQUIRED: '3',
			},
		});
		assert.strictEqual(result.status, 1);
		assert.match(result.stderr, /2 cross-model reviews reported .*policy asks for 3/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the action enforces framing inputs through the real entrypoint', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-framing-'));
	const event = path.join(dir, 'event.json');
	const prFiles = path.join(dir, 'pr-files.json');
	writeFileSync(event, JSON.stringify({ pull_request: human({ body: '' }) }));
	writeFileSync(prFiles, JSON.stringify(framingFiles(['resources/Table.ts'])));
	const execute = (body) => {
		writeFileSync(event, JSON.stringify({ pull_request: human({ body }) }));
		return spawnSync(process.execPath, [SCRIPT], {
			encoding: 'utf8',
			env: {
				...CLEAN_ENV,
				GITHUB_EVENT_PATH: event,
				INPUT_FRAMING_MODE: 'enforce',
				INPUT_FRAMING_PATHS: 'resources/Table.ts\nreplication/**',
				INPUT_PR_FILES_READY: 'true',
				INPUT_PR_FILES: prFiles,
			},
		});
	};
	try {
		const missing = execute('Summary');
		assert.strictEqual(missing.status, 1);
		assert.match(missing.stderr, /::error::Framing verdict/);
		const accepted = execute('Summary\n\nFraming-Verdict: chosen-approach-sound');
		assert.strictEqual(accepted.status, 0);
		assert.match(accepted.stdout, /framing-verdict \[enforce\].*accepted framing verdict/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('invalid framing configuration does not suppress orthogonal reporting', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-framing-config-'));
	const event = path.join(dir, 'event.json');
	const summary = path.join(dir, 'summary.md');
	writeFileSync(event, JSON.stringify({ pull_request: human({ body: 'Summary' }) }));
	const execute = (mode) =>
		spawnSync(process.execPath, [SCRIPT], {
			encoding: 'utf8',
			env: {
				...CLEAN_ENV,
				GITHUB_EVENT_PATH: event,
				GITHUB_STEP_SUMMARY: summary,
				INPUT_FRAMING_MODE: mode,
				INPUT_FRAMING_PATHS: '/resources/Table.ts',
			},
		});
	try {
		const report = execute('report');
		assert.strictEqual(report.status, 0);
		assert.match(readFileSync(summary, 'utf8'), /### Cross-model review coverage/);
		assert.match(readFileSync(summary, 'utf8'), /### Framing verdict — ⚠️ report-only/);
		const enforce = execute('enforce');
		assert.strictEqual(enforce.status, 1);
		assert.match(enforce.stderr, /::error::Framing verdict: invalid framing configuration/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the easy-waiver caps reach the evaluator through action inputs', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-easy-'));
	const file = path.join(dir, 'event.json');
	const body = `${covered('codex')}\n\nComplexity: easy`;
	writeFileSync(file, JSON.stringify({ pull_request: pr({ body, additions: 300, deletions: 0 }) }));
	try {
		const withEnv = (env) =>
			spawnSync(process.execPath, [SCRIPT], {
				encoding: 'utf8',
				env: { ...CLEAN_ENV, GITHUB_EVENT_PATH: file, INPUT_MODE: 'enforce', ...env },
			});
		assert.strictEqual(withEnv({}).status, 1, 'the default 150-line cap refuses a 300-line easy claim');
		assert.strictEqual(withEnv({ INPUT_EASY_MAX_LINES: '400' }).status, 0, 'a raised cap reaches the evaluator');
		// Zero disables the waiver rather than erroring.
		const off = withEnv({ INPUT_EASY_MAX_LINES: '0' });
		assert.strictEqual(off.status, 1);
		assert.doesNotMatch(off.stderr, /invalid easy-max-lines/);
		assert.match(withEnv({ INPUT_EASY_MAX_LINES: '-1' }).stderr, /invalid easy-max-lines/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('format mode off never reads a PR-files artifact', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-off-'));
	const file = path.join(dir, 'event.json');
	writeFileSync(file, JSON.stringify({ pull_request: pr() }));
	try {
		const result = spawnSync(process.execPath, [SCRIPT], {
			encoding: 'utf8',
			env: {
				...CLEAN_ENV,
				GITHUB_EVENT_PATH: file,
				INPUT_FORMAT_MODE: 'off',
				INPUT_PR_FILES_READY: 'true',
				INPUT_PR_FILES: path.join(dir, 'missing.json'),
			},
		});
		assert.strictEqual(result.status, 0);
		assert.doesNotMatch(result.stderr, /missing\.json/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('a superseded action run does not read or warn about PR-files evidence', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-superseded-'));
	const file = path.join(dir, 'event.json');
	writeFileSync(file, JSON.stringify({ pull_request: pr() }));
	try {
		const result = spawnSync(process.execPath, [SCRIPT], {
			encoding: 'utf8',
			env: {
				...CLEAN_ENV,
				GITHUB_EVENT_PATH: file,
				INPUT_FORMAT_MODE: 'enforce',
				INPUT_PR_FILES_SUPERSEDED: 'true',
				INPUT_PR_FILES_READY: 'true',
				INPUT_PR_FILES: path.join(dir, 'missing.json'),
			},
		});
		assert.strictEqual(result.status, 0);
		assert.match(result.stdout, /exempt: superseded by a newer PR head/);
		assert.doesNotMatch(result.stderr, /PR-files/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('an oversized normalized PR-files artifact is bounded before parsing', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-large-'));
	const event = path.join(dir, 'event.json');
	const prFiles = path.join(dir, 'pr-files.json');
	writeFileSync(event, JSON.stringify({ pull_request: pr() }));
	writeFileSync(prFiles, Buffer.alloc(4 * 1024 * 1024 + 1));
	try {
		const execute = (formatMode) =>
			spawnSync(process.execPath, [SCRIPT], {
				encoding: 'utf8',
				env: {
					...CLEAN_ENV,
					GITHUB_EVENT_PATH: event,
					INPUT_FORMAT_MODE: formatMode,
					INPUT_PR_FILES_READY: 'true',
					INPUT_PR_FILES: prFiles,
				},
			});
		const report = execute('report');
		assert.strictEqual(report.status, 0);
		assert.match(report.stderr, /artifact exceeds 4194304 bytes/);
		assert.match(report.stdout, /review-coverage \[report\]/, 'artifact failures must not suppress coverage output');
		const enforce = execute('enforce');
		assert.strictEqual(enforce.status, 1);
		assert.match(enforce.stderr, /PR-files evidence is unavailable/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the action consumes a produced PR-files artifact end to end', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-artifact-'));
	const event = path.join(dir, 'event.json');
	const prFiles = path.join(dir, 'pr-files.json');
	const hash = 'db526bfa2603e0ee94ab17a9ea8c2b8bd02e1f626dd6907624cfe8508ad356ba';
	const link = `https://github.com/HarperFast/harper/pull/2338/changes?w=1#diff-${hash}R211`;
	writeFileSync(
		event,
		JSON.stringify({
			number: 2338,
			repository: { full_name: 'HarperFast/harper' },
			pull_request: pr({ body: `Summary with [current code](${link}).\n\n## Verification\n\nFocused test passed.` }),
		})
	);
	writeFileSync(
		prFiles,
		JSON.stringify(normalizePrFiles([[{ filename: 'resources/auditStore.ts', patch: '@@ -200,21 +205,62 @@' }]]))
	);
	try {
		const result = spawnSync(process.execPath, [SCRIPT], {
			encoding: 'utf8',
			env: {
				...CLEAN_ENV,
				GITHUB_EVENT_PATH: event,
				INPUT_FORMAT_MODE: 'report',
				INPUT_PR_FILES_READY: 'true',
				INPUT_PR_FILES: prFiles,
			},
		});
		assert.strictEqual(result.status, 0);
		assert.match(result.stdout, /pr-format \[report\]: compliant/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the collector CLI writes a normalized stdin artifact', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-collector-'));
	const output = path.join(dir, 'pr-files.json');
	try {
		const result = spawnSync(process.execPath, [COLLECTOR, output], {
			encoding: 'utf8',
			input: JSON.stringify([[{ filename: 'new.js', previous_filename: 'old.js', patch: '@@ -0,0 +1,2 @@\n+a\n+b' }]]),
		});
		assert.strictEqual(result.status, 0);
		const normalized = JSON.parse(readFileSync(output, 'utf8')).files[0];
		assert.strictEqual(normalized.previousPath, 'old.js');
		assert.deepStrictEqual(normalized.ranges, { L: [], R: [[1, 2]] });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('a schema-invalid artifact becomes unavailable evidence without hiding coverage', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-schema-'));
	const event = path.join(dir, 'event.json');
	const prFiles = path.join(dir, 'pr-files.json');
	writeFileSync(event, JSON.stringify({ pull_request: pr() }));
	writeFileSync(prFiles, JSON.stringify({ version: 1, complete: true, files: {} }));
	try {
		const result = spawnSync(process.execPath, [SCRIPT], {
			encoding: 'utf8',
			env: {
				...CLEAN_ENV,
				GITHUB_EVENT_PATH: event,
				INPUT_FORMAT_MODE: 'report',
				INPUT_PR_FILES_READY: 'true',
				INPUT_PR_FILES: prFiles,
			},
		});
		assert.strictEqual(result.status, 0);
		assert.match(result.stdout, /review-coverage \[report\]/);
		assert.match(result.stderr, /invalid normalized PR-files artifact/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('a step-summary write failure does not change the coverage verdict', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-summary-'));
	const file = path.join(dir, 'event.json');
	writeFileSync(file, JSON.stringify({ pull_request: pr() }));
	try {
		const report = spawnSync(process.execPath, [SCRIPT, '--event', file], {
			encoding: 'utf8',
			env: { ...CLEAN_ENV, GITHUB_STEP_SUMMARY: dir },
		});
		assert.strictEqual(report.status, 0);
		assert.match(report.stderr, /could not write the step summary/);
		assert.match(report.stderr, /::warning::0 cross-model reviews reported/);

		const compliant = { pull_request: pr({ body: covered('codex,gemini') }) };
		writeFileSync(file, JSON.stringify(compliant));
		const enforce = spawnSync(process.execPath, [SCRIPT, '--event', file, '--mode', 'enforce'], {
			encoding: 'utf8',
			env: { ...CLEAN_ENV, GITHUB_STEP_SUMMARY: dir },
		});
		assert.strictEqual(enforce.status, 0);
		assert.match(enforce.stderr, /could not write the step summary/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('a blocked adjudicator fails enforcement however many families ran', () => {
	const footer = (extra) =>
		`<sub>Review-Coverage: authored=claude; ran=cursor-composer,gemini,codex; ${extra}rounds=4; full=4 @ ${HEAD.slice(0, 12)}</sub>`;
	const blocked = evaluateCiCoverage(
		pr({ body: footer('blocked=domain(exit--1); declined=cursor-grok,cursor-kimi,cursor-muse; ') }),
		{ mode: 'enforce' }
	);
	assert.strictEqual(blocked.count, 3);
	assert.strictEqual(blocked.compliant, false);
	assert.strictEqual(blocked.pass, false);
	assert.match(blocked.summary, /adjudication blocked/);
	assert.match(blocked.detail, /adjudicator \(`domain`\) is blocked \(exit--1\)/);
	assert.strictEqual(evaluateCiCoverage(pr({ body: footer('blocked=domain(exit--1); ') })).pass, true, 'report mode');

	const afterAnother = evaluateCiCoverage(pr({ body: footer('blocked=cursor-grok(auth),domain(timeout); ') }), {
		mode: 'enforce',
	});
	assert.strictEqual(afterAnother.adjudicatorBlocked, 'timeout', 'domain listed after another blocked leg');

	for (const extra of ['adjudicated=domain; ', 'declined=domain; ', 'blocked=gemini(timeout); ', '']) {
		const r = evaluateCiCoverage(pr({ body: footer(extra) }), { mode: 'enforce' });
		assert.strictEqual(r.pass, true, extra || 'no adjudicator segment');
	}

	const easy = evaluateCiCoverage(
		pr({
			body: `Complexity: easy\n\n<sub>Review-Coverage: authored=claude; ran=gemini; blocked=domain(exit--1); rounds=1 @ ${HEAD.slice(0, 12)}</sub>`,
			additions: 10,
			deletions: 2,
		}),
		{ mode: 'enforce' }
	);
	assert.strictEqual(easy.pass, false, 'the easy-diff waiver does not waive adjudication');
});

test('the CLI tells a blocked-adjudicator PR to rerun the review, not to report more families', () => {
	const body = `<sub>Review-Coverage: authored=claude; ran=cursor-composer,gemini,codex; blocked=domain(exit--1); rounds=4; full=4 @ ${PIN}</sub>`;
	const result = runResult({ pull_request: pr({ body }) }, '--mode', 'enforce');
	assert.strictEqual(result.status, 1);
	const error = result.stderr.split('\n').find((line) => line.startsWith('::error::'));
	assert.strictEqual(error.match(/rerun the pre-push review/g)?.length, 1, error);
	assert.doesNotMatch(result.stderr, /report the reviews in the PR description/);
});

const lateFooter = (extra) =>
	`<sub>Review-Coverage: authored=claude; ran=codex,gemini; ${extra}rounds=2; full=1 @ ${PIN}</sub>`;

test('a non-draft PR whose footer still shows a late leg pending fails enforcement, naming the leg and the fix', () => {
	for (const extra of ['pending=cursor-grok; ', 'pending=cursor-grok; adjudicated=domain; '])
		assert.strictEqual(coverageFooterProblem(lateFooter(extra)), '', extra);
	const r = evaluateCiCoverage(pr({ body: lateFooter('pending=cursor-grok; adjudicated=domain; ') }), {
		mode: 'enforce',
	});
	assert.strictEqual(r.count, 2);
	assert.deepStrictEqual(r.pendingLegs, ['cursor-grok']);
	assert.strictEqual(r.compliant, false);
	assert.strictEqual(r.pass, false);
	assert.match(r.detail, /late review leg `cursor-grok` is still pending/);
	assert.match(r.summary, /late review leg pending/);
	assert.match(r.detail, /--wait-late/);
	assert.match(r.detail, /--fold-late/);
	assert.match(r.detail, /self-fold/);
	assert.strictEqual(evaluateCiCoverage(pr({ body: lateFooter('pending=cursor-grok; ') })).pass, true, 'report mode');
});

test('a draft PR with a pending late leg passes with a note', () => {
	const r = evaluateCiCoverage(pr({ body: lateFooter('pending=cursor-grok; '), draft: true }), { mode: 'enforce' });
	assert.strictEqual(r.pass, true);
	assert.match(
		r.exempt,
		/^draft — checked again at ready-for-review; late review leg `cursor-grok` must be adjudicated first/
	);
	assert.match(r.summary, /cursor-grok/);
});

test('a late leg that was adjudicated or never launched does not fail enforcement', () => {
	for (const extra of ['adjudicated=domain; ', '']) {
		const r = evaluateCiCoverage(pr({ body: lateFooter(extra) }), { mode: 'enforce' });
		assert.strictEqual(r.pass, true, extra || 'no late segment');
		assert.deepStrictEqual(r.pendingLegs, []);
		assert.doesNotMatch(r.detail, /pending/);
	}
});

test('the easy-diff waiver does not waive a pending late leg', () => {
	const r = evaluateCiCoverage(
		pr({
			body: `Complexity: easy\n\n<sub>Review-Coverage: authored=claude; ran=gemini; pending=cursor-grok; rounds=1 @ ${PIN}</sub>`,
			additions: 10,
			deletions: 2,
		}),
		{ mode: 'enforce' }
	);
	assert.strictEqual(r.pass, false);
});

test('a malformed pending segment is the existing strict-format failure', () => {
	for (const [extra, problem] of [
		['pending=; ', /has `pending=` entry ``, not a leg name/],
		['pending=cursor-grok,cursor-grok; ', /repeats a leg in `pending=`/],
		['pending; ', /segment `pending` the helper does not write/],
	]) {
		const footer = lateFooter(extra);
		assert.match(coverageFooterProblem(footer), problem, extra);
		const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
		assert.strictEqual(r.pass, false, extra);
		assert.match(r.detail, /counts 0 toward enforcement/, extra);
		assert.deepStrictEqual(r.pendingLegs, []);
	}
	assert.match(
		coverageFooterProblem(lateFooter('adjudicated=domain; pending=cursor-grok; ')),
		/has `pending=` after `adjudicated=`/
	);
});

test('the CLI tells a pending-late-leg PR to fold the leg, not to report more families', () => {
	const body = lateFooter('pending=cursor-grok; ');
	const result = runResult({ pull_request: pr({ body }) }, '--mode', 'enforce');
	assert.strictEqual(result.status, 1);
	const error = result.stderr.split('\n').find((line) => line.startsWith('::error::'));
	assert.match(error, /`cursor-grok` is still pending/);
	assert.match(error, /--fold-late/);
	assert.doesNotMatch(result.stderr, /report the reviews in the PR description/);
	const draft = runResult({ pull_request: pr({ body, draft: true }) }, '--mode', 'enforce');
	assert.strictEqual(draft.status, 0);
	assert.match(draft.stdout, /exempt: draft.*cursor-grok/);
});

test('the `late=` token gates a ready PR on any `:pending` entry, with or without the older `pending=`', () => {
	for (const footer of [
		lateFooter('late=cursor-grok:pending; adjudicated=domain; '),
		lateFooter('pending=cursor-grok; late=cursor-grok:pending; adjudicated=domain; '),
	]) {
		assert.strictEqual(coverageFooterProblem(footer), '', footer);
		const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
		assert.strictEqual(r.pass, false, footer);
		assert.deepStrictEqual(r.pendingLegs, ['cursor-grok'], footer);
		assert.match(r.detail, /late review leg `cursor-grok` is still pending/);
		const draft = evaluateCiCoverage(pr({ body: footer, draft: true }), { mode: 'enforce' });
		assert.strictEqual(draft.pass, true, footer);
		assert.match(draft.exempt, /late review leg `cursor-grok` must be adjudicated first/);
	}
	for (const state of ['adjudicated', 'failed', 'timeout', 'lost', 'no-scope']) {
		const r = evaluateCiCoverage(pr({ body: lateFooter(`late=cursor-grok:${state}; adjudicated=domain; `) }), {
			mode: 'enforce',
		});
		assert.strictEqual(r.pass, true, state);
		assert.deepStrictEqual(r.pendingLegs, [], state);
	}
});

test('a malformed `late=` segment is the existing strict-format failure', () => {
	for (const [extra, problem] of [
		['late=cursor-grok; ', /`late=` entry `cursor-grok`, not `<leg>:<state>`/],
		['late=cursor-grok:running; ', /`late=` entry `cursor-grok:running`, whose state is not one of/],
		['late=cursor-grok:pending,cursor-grok:adjudicated; ', /repeats a leg in `late=`/],
	]) {
		const footer = lateFooter(extra);
		assert.match(coverageFooterProblem(footer), problem, extra);
		const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
		assert.strictEqual(r.pass, false, extra);
		assert.match(r.detail, /counts 0 toward enforcement/, extra);
		assert.deepStrictEqual(r.pendingLegs, [], extra);
	}
	assert.match(
		coverageFooterProblem(lateFooter('late=cursor-grok:pending; pending=cursor-grok; ')),
		/has `pending=` after `late=`/
	);
	assert.match(
		coverageFooterProblem(lateFooter('adjudicated=domain; late=cursor-grok:adjudicated; ')),
		/has `late=` after `adjudicated=`/
	);
});

test('an exempt PR with a pending late leg passes without the fold advice', () => {
	const r = evaluateCiCoverage(pr({ body: lateFooter('late=cursor-grok:pending; '), additions: 1, deletions: 1 }), {
		mode: 'enforce',
	});
	assert.strictEqual(r.pass, true);
	assert.match(r.exempt, /trivial change/);
	assert.doesNotMatch(r.detail, /still pending/);
});

// The helper's own output (skills-internal#391 `formatReviewCoverage`) for a round left with Grok pending.
const urgencyFooter = (urgency, ran = 'codex,gemini') =>
	`<sub>Review-Coverage: authored=claude; ran=${ran}; pending=cursor-grok; late=cursor-grok:pending; adjudicated=domain; ${urgency ? `urgency=${urgency}; ` : ''}rounds=1 @ ${PIN}</sub>`;

test('a ready PR at fast or urgent urgency passes with its late leg pending, with a notice naming the leg', () => {
	for (const urgency of ['fast', 'urgent']) {
		for (const footer of [
			urgencyFooter(urgency),
			lateFooter(`late=cursor-grok:pending; adjudicated=domain; urgency=${urgency}; `),
			lateFooter(`pending=cursor-grok; urgency=${urgency}; `),
		]) {
			assert.strictEqual(coverageFooterProblem(footer), '', footer);
			const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
			assert.strictEqual(r.pass, true, footer);
			assert.strictEqual(r.compliant, true, footer);
			assert.strictEqual(r.exempt, '', footer);
			assert.strictEqual(r.urgency, urgency);
			assert.strictEqual(r.pendingHeld, false);
			assert.deepStrictEqual(r.pendingLegs, ['cursor-grok'], footer);
			assert.match(
				r.lateNotice,
				new RegExp(`late review leg \`cursor-grok\` is still pending.*\`urgency=${urgency}\``)
			);
			assert.match(r.detail, /late review leg `cursor-grok` is still pending/);
			assert.doesNotMatch(r.detail, /--fold-late/);
			assert.doesNotMatch(r.summary, /late review leg pending/);
		}
	}
	const two = evaluateCiCoverage(
		pr({ body: lateFooter('late=cursor-grok:pending,cursor-composer:pending; urgency=fast; ') }),
		{ mode: 'enforce' }
	);
	assert.strictEqual(two.pass, true);
	assert.match(two.lateNotice, /late review leg `cursor-grok`, `cursor-composer` is still pending/);
});

test('without a fast or urgent segment a pending late leg still fails a ready PR', () => {
	const r = evaluateCiCoverage(pr({ body: urgencyFooter('') }), { mode: 'enforce' });
	assert.strictEqual(r.urgency, 'normal');
	assert.strictEqual(r.pendingHeld, true);
	assert.strictEqual(r.pass, false);
	assert.strictEqual(r.lateNotice, '');
	assert.match(
		r.detail,
		/late review leg `cursor-grok` is still pending in the `Review-Coverage:` footer.*--fold-late/
	);
});

test('urgency releases only the pending hold: short coverage, a blocked adjudicator and a higher floor still fail', () => {
	for (const urgency of ['fast', 'urgent']) {
		for (const ran of ['gemini', 'none']) {
			const r = evaluateCiCoverage(pr({ body: urgencyFooter(urgency, ran) }), { mode: 'enforce' });
			assert.strictEqual(r.pass, false, `${urgency} ${ran}`);
			assert.strictEqual(r.lateNotice, '', `${urgency} ${ran}`);
			assert.doesNotMatch(r.detail, /still pending/, `${urgency} ${ran}`);
		}
		const blocked = evaluateCiCoverage(
			pr({
				body: lateFooter(`late=cursor-grok:pending; blocked=domain(exit--1); urgency=${urgency}; `),
			}),
			{ mode: 'enforce' }
		);
		assert.strictEqual(blocked.pass, false, urgency);
		assert.strictEqual(blocked.lateNotice, '');
		assert.match(blocked.summary, /adjudication blocked/);
		const higherFloor = evaluateCiCoverage(pr({ body: urgencyFooter(urgency) }), { mode: 'enforce', required: 3 });
		assert.strictEqual(higherFloor.pass, false, urgency);
		assert.strictEqual(higherFloor.lateNotice, '');
		const met = evaluateCiCoverage(pr({ body: urgencyFooter(urgency, 'codex,gemini,cursor-composer') }), {
			mode: 'enforce',
			required: 3,
		});
		assert.strictEqual(met.pass, true, urgency);
		assert.match(met.lateNotice, /cursor-grok/);
	}
});

const easyBody = (footer) => pr({ body: `Complexity: easy\n\n${footer}`, additions: 10, deletions: 2 });
const easyPr = (ran, urgency) => easyBody(urgencyFooter(urgency, ran));

test('the easy-diff waiver does not cover a pending late leg at fast or urgent urgency either', () => {
	for (const urgency of ['fast', 'urgent']) {
		const r = evaluateCiCoverage(easyPr('gemini', urgency), { mode: 'enforce' });
		assert.strictEqual(r.pass, false, urgency);
		assert.strictEqual(r.exempt, '');
		assert.strictEqual(r.pendingHeld, true, 'the pending leg is what fails it');
		assert.strictEqual(r.lateNotice, '');
		assert.match(r.summary, /late review leg pending/);
		assert.match(
			r.detail,
			/`Complexity: easy` does not waive while a late review leg is pending, at any urgency; late review leg `cursor-grok` is still pending.*--fold-late/
		);
		const full = evaluateCiCoverage(easyPr('codex,gemini', urgency), { mode: 'enforce' });
		assert.strictEqual(full.pass, true, urgency);
		assert.strictEqual(full.exempt, '', 'passes on full coverage, not on the waiver');
		assert.match(full.lateNotice, /cursor-grok/);
	}
	const folded = evaluateCiCoverage(
		pr({
			body: `Complexity: easy\n\n<sub>Review-Coverage: authored=claude; ran=gemini; late=cursor-grok:adjudicated; urgency=fast; rounds=1 @ ${PIN}</sub>`,
			additions: 10,
			deletions: 2,
		}),
		{ mode: 'enforce' }
	);
	assert.strictEqual(folded.pass, true);
	assert.match(folded.exempt, /^Complexity: easy/);
});

test('an easy PR at fast urgency that a fold would not rescue is not told to fold', () => {
	for (const [label, footerPr] of [
		['no outside review', easyPr('none', 'fast')],
		[
			'blocked adjudicator',
			easyBody(
				`<sub>Review-Coverage: authored=claude; ran=gemini; late=cursor-grok:pending; blocked=domain(exit--1); urgency=fast; rounds=1 @ ${PIN}</sub>`
			),
		],
	]) {
		const r = evaluateCiCoverage(footerPr, { mode: 'enforce' });
		assert.strictEqual(r.pass, false, label);
		assert.strictEqual(r.pendingHeld, false, label);
		assert.doesNotMatch(r.detail, /--fold-late|does not waive while/, label);
	}
});

test('a draft with a pending late leg still passes; its note says whether the leg holds it at ready-for-review', () => {
	const released = (urgency) =>
		`draft — checked again at ready-for-review; late review leg \`cursor-grok\` is still pending; \`urgency=${urgency}\` does not hold ready-for-review on it`;
	for (const urgency of ['fast', 'urgent']) {
		for (const ran of ['codex,gemini', 'gemini']) {
			const r = evaluateCiCoverage(pr({ body: urgencyFooter(urgency, ran), draft: true }), { mode: 'enforce' });
			assert.strictEqual(r.pass, true, `${urgency} ${ran}`);
			assert.strictEqual(r.lateNotice, '');
			assert.strictEqual(r.exempt, released(urgency), `${urgency} ${ran}`);
		}
		const easy = evaluateCiCoverage({ ...easyPr('gemini', urgency), draft: true }, { mode: 'enforce' });
		assert.strictEqual(easy.pass, true);
		assert.match(
			easy.exempt,
			/late review leg `cursor-grok` must be adjudicated first$/,
			'the easy waiver needs the fold'
		);
	}
	const normal = evaluateCiCoverage(pr({ body: urgencyFooter(''), draft: true }), { mode: 'enforce' });
	assert.match(normal.exempt, /late review leg `cursor-grok` must be adjudicated first$/);
});

test('bot, external and trivial PRs stay exempt at fast urgency, without a notice', () => {
	for (const over of [
		{ user: { login: 'renovate[bot]', type: 'Bot' } },
		{ author_association: 'CONTRIBUTOR' },
		{ additions: 1, deletions: 1 },
	]) {
		const r = evaluateCiCoverage(pr({ body: urgencyFooter('fast'), ...over }), { mode: 'enforce' });
		assert.strictEqual(r.pass, true, JSON.stringify(over));
		assert.notStrictEqual(r.exempt, '');
		assert.strictEqual(r.lateNotice, '');
	}
});

test('a footer with no pending leg reads its urgency without a notice', () => {
	const r = evaluateCiCoverage(pr({ body: lateFooter('late=cursor-grok:adjudicated; urgency=urgent; ') }), {
		mode: 'enforce',
	});
	assert.strictEqual(r.pass, true);
	assert.strictEqual(r.urgency, 'urgent');
	assert.strictEqual(r.lateNotice, '');
	assert.doesNotMatch(r.detail, /pending/);
});

test('a malformed urgency segment is a strict-format failure that cannot release the hold', () => {
	for (const [extra, problem] of [
		['urgency=normal; ', /has `urgency=normal`, not fast or urgent \(the helper omits the segment at normal urgency\)/],
		['urgency=asap; ', /has `urgency=asap`, not fast or urgent/],
		['urgency=FAST; ', /has `urgency=FAST`, not fast or urgent/],
		['urgency=; ', /has `urgency=`, not fast or urgent/],
		['urgency; ', /segment `urgency` the helper does not write/],
		['urgency=fast; urgency=fast; ', /repeats `urgency=`/],
		['urgency=fast; declined=muse; ', /has `declined=` after `urgency=`/],
	]) {
		const footer = lateFooter(`late=cursor-grok:pending; ${extra}`);
		assert.match(coverageFooterProblem(footer), problem, extra);
		const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
		assert.strictEqual(r.pass, false, extra);
		assert.strictEqual(r.compliant, false, extra);
		assert.strictEqual(r.count, 2, 'still reported');
		assert.match(r.detail, /counts 0 toward enforcement/, extra);
		assert.strictEqual(r.lateNotice, '', extra);
	}
	assert.match(
		coverageFooterProblem(
			`<sub>Review-Coverage: authored=claude; ran=codex,gemini; rounds=2; urgency=fast @ ${PIN}</sub>`
		),
		/has `urgency=` after `rounds=`/
	);
});

test('only the latest footer decides the urgency', () => {
	const later = (footer) => `${urgencyFooter('fast')}\n\nA later round:\n\n${footer}`;
	const normal = evaluateCiCoverage(pr({ body: later(urgencyFooter('')) }), { mode: 'enforce' });
	assert.strictEqual(normal.pass, false, 'a later normal round restores the hold');
	assert.strictEqual(normal.pendingHeld, true);
	const broken = evaluateCiCoverage(pr({ body: later(urgencyFooter('soon')) }), { mode: 'enforce' });
	assert.strictEqual(broken.pass, false, 'a malformed latest footer cannot inherit the earlier urgency');
	assert.strictEqual(broken.urgency, 'normal');
	const fast = evaluateCiCoverage(pr({ body: `${urgencyFooter('')}\n\n${urgencyFooter('fast')}` }), {
		mode: 'enforce',
	});
	assert.strictEqual(fast.pass, true);
});

test('the CLI passes a fast-urgency PR with a pending leg and annotates it with a notice', () => {
	const result = runResult({ pull_request: pr({ body: urgencyFooter('fast') }) }, '--mode', 'enforce');
	assert.strictEqual(result.status, 0, result.stderr);
	const notice = result.stdout.split('\n').find((line) => line.startsWith('::notice::'));
	assert.match(notice, /^::notice::late review leg `cursor-grok` is still pending.*`urgency=fast`/);
	assert.doesNotMatch(result.stderr, /::(?:error|warning)::/);

	const dir = mkdtempSync(path.join(tmpdir(), 'rc-urgency-'));
	const event = path.join(dir, 'event.json');
	const summary = path.join(dir, 'summary.md');
	writeFileSync(event, JSON.stringify({ pull_request: pr({ body: urgencyFooter('urgent') }) }));
	try {
		const withSummary = spawnSync(process.execPath, [SCRIPT, '--event', event, '--mode', 'enforce'], {
			encoding: 'utf8',
			env: { ...CLEAN_ENV, GITHUB_STEP_SUMMARY: summary },
		});
		assert.strictEqual(withSummary.status, 0, withSummary.stderr);
		const text = readFileSync(summary, 'utf8');
		assert.match(text, /^### Cross-model review coverage — ✅$/m);
		assert.match(text, /late review leg `cursor-grok` is still pending.*`urgency=urgent`/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the CLI fails a fast-urgency PR that is short on coverage with the coverage remedy, not the fold remedy', () => {
	const result = runResult({ pull_request: pr({ body: urgencyFooter('fast', 'gemini') }) }, '--mode', 'enforce');
	assert.strictEqual(result.status, 1);
	const error = result.stderr.split('\n').find((line) => line.startsWith('::error::'));
	assert.match(error, /report the reviews in the PR description to pass/);
	assert.doesNotMatch(result.stdout, /::notice::/);

	const normal = runResult({ pull_request: pr({ body: urgencyFooter('') }) }, '--mode', 'enforce');
	assert.strictEqual(normal.status, 1);
	assert.match(normal.stderr, /`cursor-grok` is still pending.*--fold-late/);
	assert.doesNotMatch(normal.stdout, /::notice::/);
});

test('the CLI gives an easy fast-urgency PR held by its pending leg the fold remedy', () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-easy-urgency-'));
	const event = path.join(dir, 'event.json');
	const summary = path.join(dir, 'summary.md');
	writeFileSync(event, JSON.stringify({ pull_request: easyPr('gemini', 'fast') }));
	try {
		const result = spawnSync(process.execPath, [SCRIPT, '--event', event, '--mode', 'enforce'], {
			encoding: 'utf8',
			env: { ...CLEAN_ENV, GITHUB_STEP_SUMMARY: summary },
		});
		assert.strictEqual(result.status, 1);
		const error = result.stderr.split('\n').find((line) => line.startsWith('::error::'));
		assert.match(error, /does not waive while a late review leg is pending.*--fold-late/);
		assert.doesNotMatch(error, /report the reviews in the PR description/);
		assert.match(readFileSync(summary, 'utf8'), /A late review leg \(`cursor-grok`\) is still pending/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('qualified adjudication preserves urgency policy without supplying outside coverage', () => {
	const footer = (urgency, ran = 'claude,gemini', extra = '') =>
		`<sub>Review-Coverage: authored=codex; ran=${ran}; late=cursor-grok:pending; adjudicated=domain(claude); ${extra}${urgency ? `urgency=${urgency}; ` : ''}rounds=2 @ ${PIN}</sub>`;
	for (const urgency of ['', 'fast', 'urgent']) {
		const result = evaluateCiCoverage(pr({ body: footer(urgency) }), { mode: 'enforce' });
		assert.strictEqual(result.pass, Boolean(urgency), urgency || 'normal');
		assert.strictEqual(result.count, 2);
		assert.strictEqual(result.pendingHeld, !urgency);
		assert.strictEqual(result.adjudicatorBlocked, '');
		const short = evaluateCiCoverage(pr({ body: footer(urgency, 'claude') }), { mode: 'enforce' });
		assert.strictEqual(short.pass, false, 'urgency and adjudication cannot supply a missing reviewer');
		assert.strictEqual(short.count, 1);
		const historical = evaluateCiCoverage(pr({ body: footer(urgency, 'claude,gemini', 'blocked=domain(timeout); ') }), {
			mode: 'enforce',
		});
		assert.strictEqual(historical.pass, Boolean(urgency));
		assert.strictEqual(historical.adjudicatorBlocked, '');
	}
});

const floorFooter = (ran, rest = '', tail = '') =>
	`<sub>Review-Coverage: authored=claude; ran=${ran}; ${rest}rounds=2; full=1${tail} @ ${PIN}</sub>`;

test('an unknown leg in ran= is not counted, and the known legs still meet the floor', () => {
	const footer = floorFooter('codex,gemini,minimax');
	assert.strictEqual(coverageFooterProblem(footer), '');
	const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce', required: 2 });
	assert.strictEqual(r.pass, true);
	assert.strictEqual(r.compliant, true);
	assert.strictEqual(r.count, 2);
	assert.deepStrictEqual(r.families, ['google', 'openai']);
	assert.match(r.unknownNotice, /names `minimax` in `ran=`, which this check does not know: not counted/);
	assert.match(r.detail, /`minimax` in `ran=`/);
	assert.doesNotMatch(r.detail, /counts 0 toward enforcement/);
});

test('ran=codex3,gemini3,codex counts the Codex family once, with a notice', () => {
	const r = evaluateCiCoverage(pr({ body: floorFooter('codex3,gemini3,codex') }), { mode: 'enforce' });
	assert.strictEqual(r.count, 1);
	assert.deepStrictEqual(r.families, ['openai']);
	assert.strictEqual(r.pass, false);
	assert.match(r.unknownNotice, /`codex3` in `ran=`, `gemini3` in `ran=`/);
});

test('the second Codex and Gemini passes are known legs of their base families, never an extra one', () => {
	const both = floorFooter('codex,codex2,gemini,gemini2');
	assert.strictEqual(coverageFooterProblem(both), '');
	const r = evaluateCiCoverage(pr({ body: both }), { mode: 'enforce' });
	assert.strictEqual(r.count, 2);
	assert.deepStrictEqual(r.families, ['google', 'openai']);
	assert.strictEqual(r.pass, true);
	assert.strictEqual(r.unknownNotice, '');
	const alone = evaluateCiCoverage(pr({ body: floorFooter('codex2,gemini2') }), { mode: 'enforce' });
	assert.strictEqual(alone.count, 2);
	const twice = evaluateCiCoverage(pr({ body: floorFooter('codex,codex2') }), { mode: 'enforce' });
	assert.strictEqual(twice.count, 1);
	assert.strictEqual(twice.pass, false);
	for (const [authored, ran] of [
		['codex', 'codex2,gemini'],
		['gemini', 'gemini2,codex'],
	]) {
		const own = evaluateCiCoverage(pr({ body: covered(ran, authored) }), { mode: 'enforce' });
		assert.strictEqual(own.count, 1, `${authored} authored: its own second pass is not outside coverage`);
	}
	for (const rest of [
		'late=codex2:adjudicated,gemini2:timeout; ',
		'blocked=codex2(auth),gemini2(timeout); ',
		'declined=codex2,gemini2; ',
	]) {
		const footer = floorFooter('codex,gemini', rest);
		assert.strictEqual(coverageFooterProblem(footer), '', rest);
		const accepted = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
		assert.strictEqual(accepted.pass, true, rest);
		assert.strictEqual(accepted.unknownNotice, '', rest);
	}
});

test('an unknown leg adds no family, even one the prose fallback would score', () => {
	for (const [unknown, known, family] of [
		['gemini-bot', 'codex', 'openai'],
		['qwen-coder', 'codex', 'openai'],
		['grok', 'codex', 'openai'],
		['codex(extra)', 'gemini', 'google'],
		['cursor-gpt5', 'gemini', 'google'],
	]) {
		const r = evaluateCiCoverage(pr({ body: floorFooter(`${known},${unknown}`) }), { mode: 'enforce' });
		assert.strictEqual(r.count, 1, unknown);
		assert.deepStrictEqual(r.families, [family], unknown);
		assert.strictEqual(r.pass, false, unknown);
		assert.match(r.summary, /policy asks for 2/, unknown);
		assert.ok(r.unknownNotice.includes(`\`${unknown}\` in \`ran=\``), unknown);
	}
});

test('adding unknown legs to any helper-shaped footer changes nothing but the notice', () => {
	for (const footer of HELPER_FOOTERS) {
		const extended = footer.replace(/ran=([^;]+)/, (_, ran) =>
			ran === 'none' ? 'ran=qwen-coder' : `ran=${ran},gemini-bot,qwen-coder`
		);
		assert.notStrictEqual(extended, footer);
		assert.strictEqual(coverageFooterProblem(extended), '', extended);
		for (const draft of [false, true]) {
			const before = evaluateCiCoverage(pr({ body: footer, draft }), { mode: 'enforce' });
			const after = evaluateCiCoverage(pr({ body: extended, draft }), { mode: 'enforce' });
			for (const field of ['pass', 'compliant', 'exempt', 'count', 'families', 'pendingLegs', 'adjudicatorBlocked'])
				assert.deepStrictEqual(after[field], before[field], `${field}: ${extended}`);
			assert.strictEqual(before.unknownNotice, '');
			assert.match(after.unknownNotice, /`qwen-coder` in `ran=`/);
		}
	}
});

test('a footer naming only unknown legs counts 0 and fails as missing coverage, not as a grammar error', () => {
	const footer = floorFooter('minimax,gemini3');
	assert.strictEqual(coverageFooterProblem(footer), '');
	const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
	assert.strictEqual(r.count, 0);
	assert.strictEqual(r.pass, false);
	assert.strictEqual(r.summary, '0 cross-model reviews reported — policy asks for 2');
	assert.doesNotMatch(r.detail, /counts 0 toward enforcement|never writes/);
	assert.match(r.unknownNotice, /`minimax` in `ran=`, `gemini3` in `ran=`/);
});

test('an unknown leg in pending= or late=…:pending does not hold a ready PR', () => {
	for (const rest of [
		'pending=minimax; ',
		'late=minimax:pending; ',
		'pending=minimax; late=cursor-grok:adjudicated,minimax:pending; adjudicated=domain; ',
	]) {
		const footer = floorFooter('codex,gemini', rest);
		assert.strictEqual(coverageFooterProblem(footer), '', rest);
		const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
		assert.strictEqual(r.pass, true, rest);
		assert.strictEqual(r.pendingHeld, false, rest);
		assert.deepStrictEqual(r.pendingLegs, [], rest);
		assert.strictEqual(r.lateNotice, '', rest);
		assert.doesNotMatch(r.detail, /still pending/, rest);
		assert.match(r.unknownNotice, /`minimax` in `(?:pending|late)=`/, rest);
	}
	const held = evaluateCiCoverage(
		pr({
			body: floorFooter('codex,gemini', 'pending=cursor-grok,minimax; late=minimax:pending,cursor-grok:pending; '),
		}),
		{ mode: 'enforce' }
	);
	assert.strictEqual(held.pass, false, 'a known gating leg beside an unknown one still holds');
	assert.deepStrictEqual(held.pendingLegs, ['cursor-grok']);

	const urgent = evaluateCiCoverage(
		pr({ body: floorFooter('codex,gemini', 'late=cursor-grok:pending,minimax:pending; urgency=urgent; ') }),
		{ mode: 'enforce' }
	);
	assert.strictEqual(urgent.pass, true);
	assert.match(urgent.lateNotice, /late review leg `cursor-grok` is still pending/);
	assert.doesNotMatch(urgent.lateNotice, /minimax/);
	assert.match(urgent.unknownNotice, /`minimax` in `late=`/);

	const easyFooter = (late) =>
		easyBody(`<sub>Review-Coverage: authored=claude; ran=gemini; late=${late}; rounds=1 @ ${PIN}</sub>`);
	const easyUnknown = evaluateCiCoverage(easyFooter('minimax:pending'), { mode: 'enforce' });
	assert.strictEqual(easyUnknown.pass, true, 'only an unknown leg pending leaves the easy waiver available');
	assert.match(easyUnknown.exempt, /^Complexity: easy/);
	const easyKnown = evaluateCiCoverage(easyFooter('minimax:pending,cursor-grok:pending'), { mode: 'enforce' });
	assert.strictEqual(easyKnown.pass, false);
	assert.strictEqual(easyKnown.pendingHeld, true);
});

test('unknown legs in declined= and blocked= are ignored; a blocked domain beside them still holds', () => {
	for (const rest of [
		'declined=minimax,muse; ',
		'blocked=minimax(auth),gemini3(timeout); ',
		'blocked=domain(gemini)(timeout); ',
	]) {
		const footer = floorFooter('codex,gemini', rest);
		assert.strictEqual(coverageFooterProblem(footer), '', rest);
		const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
		assert.strictEqual(r.pass, true, rest);
		assert.strictEqual(r.adjudicatorBlocked, '', rest);
		assert.notStrictEqual(r.unknownNotice, '', rest);
	}
	const blocked = evaluateCiCoverage(
		pr({ body: floorFooter('codex,gemini', 'blocked=minimax(timeout),domain(exit--1); ') }),
		{ mode: 'enforce' }
	);
	assert.strictEqual(blocked.pass, false);
	assert.strictEqual(blocked.adjudicatorBlocked, 'exit--1');
	const bare = evaluateCiCoverage(pr({ body: floorFooter('codex,gemini', 'blocked=domain(claude); ') }), {
		mode: 'enforce',
	});
	assert.strictEqual(bare.adjudicatorBlocked, 'claude', 'still the bare `domain` leg with reason `claude`');
	assert.strictEqual(bare.unknownNotice, '');
});

test('a name the check knows, written where the helper never writes it, still fails the grammar', () => {
	for (const [ran, rest, problem] of [
		['codex,gemini,conformance', '', /names `conformance` in `ran=`, where the helper never writes it/],
		['codex,gemini,domain(codex)', '', /names `domain\(codex\)` in `ran=`/],
		['none,codex,gemini', '', /names `none` in `ran=`/],
		['codex,gemini', 'pending=none; ', /names `none` in `pending=`/],
		['codex,gemini', 'declined=domain(claude); ', /names `domain\(claude\)` in `declined=`/],
		['codex,gemini', 'blocked=domain(claude)(timeout); ', /names `domain\(claude\)` in `blocked=`/],
		['codex,gemini', 'adjudicated=minimax; ', /names `minimax` in `adjudicated=`, which takes only domain/],
	]) {
		const footer = floorFooter(ran, rest);
		assert.match(coverageFooterProblem(footer), problem, footer);
		const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
		assert.strictEqual(r.pass, false, footer);
		assert.match(r.detail, /counts 0 toward enforcement/, footer);
		assert.strictEqual(r.unknownNotice, '', footer);
	}
});

test('a malformed or repeated leg token fails the grammar, and an unknown leg then raises no notice', () => {
	for (const [ran, rest, problem] of [
		['codex,gemini,', '', /has `ran=` entry ``, not a leg name/],
		['codex,Gemini', '', /entry `Gemini`, not a leg name/],
		['codex,gemini,mini max', '', /entry `mini max`, not a leg name/],
		['codex,gemini,minimax,minimax', '', /repeats a leg in `ran=`/],
		['codex,gemini', 'late=minimax:pending,minimax:timeout; ', /repeats a leg in `late=`/],
		['codex,gemini', 'blocked=minimax(auth),minimax(timeout); ', /repeats a leg in `blocked=`/],
		['codex,gemini', 'blocked=minimax; ', /entry `minimax`, not `<leg>\(<reason>\)`/],
		['codex,gemini,minimax', 'urgency=asap; ', /has `urgency=asap`/],
	]) {
		const footer = floorFooter(ran, rest);
		assert.match(coverageFooterProblem(footer), problem, footer);
		const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
		assert.strictEqual(r.pass, false, footer);
		assert.match(r.detail, /counts 0 toward enforcement/, footer);
		assert.strictEqual(r.unknownNotice, '', footer);
	}
});

test('an unknown segment after the known ones is ignored with a notice; anywhere else, or malformed, it fails', () => {
	for (const tail of ['; trials=codex2:adjudicated,gemini2:failed', '; trials=x; notes=a-b.c(1)+2']) {
		const footer = floorFooter('codex,gemini', '', tail);
		assert.strictEqual(coverageFooterProblem(footer), '', footer);
		const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
		assert.strictEqual(r.pass, true, footer);
		assert.strictEqual(r.count, 2, footer);
		assert.match(r.unknownNotice, /segment `trials=`/, footer);
		assert.doesNotMatch(r.unknownNotice, /codex2|adjudicated|a-b/, 'values are never echoed');
	}
	assert.strictEqual(
		coverageFooterProblem(`<sub>Review-Coverage: authored=claude; ran=codex,gemini; rounds=2; trials=x @ ${PIN}</sub>`),
		''
	);
	for (const [footer, problem] of [
		[
			`<sub>Review-Coverage: authored=claude; ran=codex,gemini; rounds=2; trials=x; full=1 @ ${PIN}</sub>`,
			/has segment `trials` before `full=`; a segment this check does not know may only follow the ones it does/,
		],
		[
			`<sub>Review-Coverage: authored=claude; ran=codex,gemini; trials=x; rounds=2 @ ${PIN}</sub>`,
			/has segment `trials` before `rounds=`/,
		],
		[floorFooter('codex,gemini', '', '; trials=a; notes=b; trials=c'), /repeats `trials=`/],
		[floorFooter('codex,gemini', '', '; trials=x;ran=none'), /segment `trials` this check does not know, whose value/],
		[floorFooter('codex,gemini', '', '; trials=x;pending=cursor-grok'), /whose value/],
		[floorFooter('codex,gemini', '', '; trials=<!--'), /whose value/],
		[floorFooter('codex,gemini', '', '; trials=`x`'), /whose value/],
		[floorFooter('codex,gemini', '', '; trials=A'), /whose value/],
		[floorFooter('codex,gemini', '', '; trials='), /whose value/],
		[floorFooter('codex,gemini', '', '; trials'), /has segment `trials` the helper does not write/],
		[floorFooter('codex,gemini', '', '; Trials=x'), /has segment `Trials` the helper does not write/],
		[`<sub>Review-Coverage: trials=x @ ${PIN}</sub>`, /has no `authored=` segment/],
	]) {
		assert.match(coverageFooterProblem(footer), problem, footer);
		const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
		assert.strictEqual(r.pass, false, footer);
		assert.match(r.detail, /counts 0 toward enforcement/, footer);
		assert.strictEqual(r.unknownNotice, '', footer);
	}
	// An HTML comment opened in an extension would hide the newer, insufficient footer from the selection.
	const masked = [floorFooter('codex,gemini', '', '; trials=<!--'), covered('none'), '-->'].join('\n');
	assert.strictEqual(evaluateCiCoverage(pr({ body: masked }), { mode: 'enforce' }).pass, false);
});

test('the CLI scores the known legs and names the unknown ones in one notice', () => {
	const sufficient = floorFooter(
		'codex,gemini,minimax',
		'late=cursor-grok:adjudicated,gemini3:pending; adjudicated=domain; declined=qwen-coder; ',
		'; trials=gemini3:pending'
	);
	const dir = mkdtempSync(path.join(tmpdir(), 'rc-unknown-'));
	const event = path.join(dir, 'event.json');
	const summary = path.join(dir, 'summary.md');
	writeFileSync(event, JSON.stringify({ pull_request: pr({ body: sufficient }) }));
	try {
		const ok = spawnSync(process.execPath, [SCRIPT, '--event', event, '--mode', 'enforce'], {
			encoding: 'utf8',
			env: { ...CLEAN_ENV, GITHUB_STEP_SUMMARY: summary },
		});
		assert.strictEqual(ok.status, 0, ok.stderr);
		const notices = ok.stdout.split('\n').filter((line) => line.startsWith('::notice::'));
		assert.strictEqual(notices.length, 1, ok.stdout);
		assert.match(
			notices[0],
			/^::notice::the `Review-Coverage:` footer names `minimax` in `ran=`, `gemini3` in `late=`, `qwen-coder` in `declined=`, segment `trials=`, which this check does not know/
		);
		assert.doesNotMatch(ok.stderr, /::(?:error|warning)::/);
		const text = readFileSync(summary, 'utf8');
		assert.match(text, /^### Cross-model review coverage — ✅$/m);
		assert.match(text, /2 cross-model reviews reported \(google, openai\)/);
		assert.match(text, /`minimax` in `ran=`/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	const unknownOnly = floorFooter('minimax');
	const short = runResult({ pull_request: pr({ body: unknownOnly }) }, '--mode', 'enforce');
	assert.strictEqual(short.status, 1);
	assert.match(short.stderr, /::error::0 cross-model reviews reported — policy asks for 2.*report the reviews/);
	assert.doesNotMatch(short.stderr, /counts 0 toward enforcement/);
	assert.match(short.stdout, /^::notice::.*`minimax` in `ran=`/m);

	const draft = runResult({ pull_request: pr({ body: unknownOnly, draft: true }) }, '--mode', 'enforce');
	assert.strictEqual(draft.status, 0, draft.stderr);
	assert.match(draft.stdout, /exempt: draft/);
	assert.match(draft.stdout, /^::notice::.*`minimax` in `ran=`/m);

	const malformed = runResult(
		{ pull_request: pr({ body: floorFooter('codex,gemini,minimax', '', '; trials=<b>') }) },
		'--mode',
		'enforce'
	);
	assert.strictEqual(malformed.status, 1);
	assert.match(malformed.stderr, /::error::.*whose value is not made of.*counts 0 toward enforcement/);
	assert.doesNotMatch(malformed.stdout, /::notice::/);
});

test('a pending second Codex or Gemini pass holds a ready PR like its base leg', () => {
	for (const rest of ['pending=codex2; ', 'late=gemini2:pending; ', 'pending=codex; ']) {
		const r = evaluateCiCoverage(pr({ body: floorFooter('codex,gemini', rest) }), { mode: 'enforce' });
		assert.strictEqual(r.pass, false, rest);
		assert.strictEqual(r.pendingHeld, true, rest);
	}
});

test('a blocked reason cannot open an HTML comment that hides a later footer', () => {
	for (const reason of ['<!--', '`x`', '<b>']) {
		for (const leg of ['cursor-grok', 'minimax']) {
			const footer = floorFooter('codex,gemini', `blocked=${leg}(${reason}); `);
			assert.match(coverageFooterProblem(footer), /`blocked=` entry .*not `<leg>\(<reason>\)`/, footer);
		}
	}
	const masked = [floorFooter('codex,gemini', 'blocked=minimax(<!--); '), covered('codex'), '-->'].join('\n');
	const r = evaluateCiCoverage(pr({ body: masked }), { mode: 'enforce' });
	assert.strictEqual(r.pass, false);
	assert.match(r.detail, /counts 0 toward enforcement/);
});

test('a value inside the coverage footer is never read as another footer field', () => {
	const footer = floorFooter('codex,gemini', 'blocked=minimax(human-review-need:4); ', '; notes=human-review-need:3');
	assert.strictEqual(coverageFooterProblem(footer), '');
	const r = evaluateCiCoverage(pr({ body: footer }), { mode: 'enforce' });
	assert.strictEqual(r.pass, true);
	assert.match(r.detail, /no Review-Attention \(or legacy Human-Review-Need\) footer/);
	const real = evaluateCiCoverage(pr({ body: `${footer}\n<sub>Human-Review-Need: 2 @ ${PIN}</sub>` }), {
		mode: 'enforce',
	});
	assert.match(real.detail, /Human-Review-Need: 2 @ head/);
});

test('a blocked reason cannot carry a line separator that a multiline reader treats as a line start', () => {
	for (const separator of ['\u2028', '\u2029']) {
		const footer = floorFooter('codex,gemini', `blocked=cursor-grok(x${separator}Complexity: easy); `);
		assert.match(coverageFooterProblem(footer), /`blocked=` entry [\s\S]*not `<leg>\(<reason>\)`/);
	}
});

test('removing the coverage footer from the field lookup does not join a label to a later line', () => {
	const body = ['<sub>Review-Attention:', floorFooter('codex,gemini'), 'skim ~5m</sub>'].join('\n');
	const r = evaluateCiCoverage(pr({ body }), { mode: 'enforce' });
	assert.match(r.detail, /no Review-Attention \(or legacy Human-Review-Need\) footer/);
});
