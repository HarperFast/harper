import { COVERAGE_REQUIRED, reportedCrossModelReviews, structuredCoverage } from './reviewGate.mjs';
import { stripFencedBlocks } from './prFormatLinks.mjs';
import { classifyPullRequest, easyDiffWaiver, isAiAuthored } from './prExemption.mjs';

// The grammar of `formatReviewCoverage` (HarperFast/skills-internal
// skills/cross-model-review/bin/prepush-policy.mjs), whose leg names come from REVIEW_LEGS there.
// A footer that helper could not have written grants no enforceable coverage; a leg in none of these
// sets is not malformed, since coverage is a floor.
export const COVERAGE_LEGS = new Set([
	'codex',
	'codex2',
	'claude',
	'claude(fallback)',
	'gemini',
	'gemini2',
	'cursor-grok',
	'cursor-composer',
	'cursor-kimi',
	'cursor-muse',
	'muse',
	'gemini-carbon',
]);
// Late legs the helper treats as experiments (LATE_LEG_KINDS `advisory` in prepush-late-legs.mjs): they
// never gate readiness, and `pending=`/`blocked=` never name them, so only a folded one reaches `ran=`.
export const ADVISORY_LATE_LEGS = new Set(['gemini-carbon']);
const GATING_LEGS = new Set([...COVERAGE_LEGS].filter((leg) => !ADVISORY_LATE_LEGS.has(leg)));
const ADJUDICATOR_LABELS = new Set(['domain', 'domain(claude)', 'domain(codex)']);
const NON_COVERAGE_LEGS = ['domain', 'conformance'];
const DECLINED_LEGS = new Set([...COVERAGE_LEGS, ...NON_COVERAGE_LEGS]);
const BLOCKED_LEGS = new Set([...GATING_LEGS, ...NON_COVERAGE_LEGS]);
const KNOWN_NAMES = new Set([...COVERAGE_LEGS, ...NON_COVERAGE_LEGS, ...ADJUDICATOR_LABELS, 'none']);
const LEG_NAME = /^[a-z0-9][a-z0-9._-]*(?:\([a-z0-9][a-z0-9._-]*\))?$/;
// Reasons and extension values exclude Markdown and HTML delimiters, which would mask a later footer
// from the line selection, and line separators, which multiline readers of the body treat as line
// starts. Extension values also exclude `;`, which dispatch's reader of the raw body splits on.
const BLOCKED_ENTRY = /^(.+)\(([^(),;@<>`\u2028\u2029]+)\)$/;
const EXTENSION_KEY = /^[a-z][a-z0-9-]*$/;
const EXTENSION_VALUE = /^[a-z0-9._:,()+-]+$/;
const sortLegs = (key, allowed, legs, unknown) => {
	for (const leg of legs) {
		if (!LEG_NAME.test(leg)) return `has \`${key}=\` entry \`${leg}\`, not a leg name`;
		if (allowed.has(leg)) continue;
		if (KNOWN_NAMES.has(leg)) return `names \`${leg}\` in \`${key}=\`, where the helper never writes it`;
		unknown.push(`\`${leg}\` in \`${key}=\``);
	}
	return new Set(legs).size === legs.length ? '' : `repeats a leg in \`${key}=\``;
};
const legList = (key, allowed) => (value, unknown) => sortLegs(key, allowed, value.split(','), unknown);
// skills-internal rules/prepush-cli.md "The footer token": `pending` until a round or the leg's own
// fold adjudicates it; the rest are consumed.
const LATE_STATES = new Set(['pending', 'adjudicated', 'failed', 'timeout', 'lost', 'no-scope']);
const positive = (key) => (value) =>
	/^[1-9]\d*$/.test(value) ? '' : `has \`${key}=${value}\`, not a positive integer`;
const SEGMENTS = new Map([
	[
		'authored',
		(value) =>
			/^(?:claude|codex|gemini|unknown)$/.test(value)
				? ''
				: `has \`authored=${value}\`, not claude, codex, gemini or unknown`,
	],
	['ran', (value, unknown) => (value === 'none' ? '' : legList('ran', COVERAGE_LEGS)(value, unknown))],
	['pending', legList('pending', GATING_LEGS)],
	[
		'late',
		(value, unknown) => {
			const legs = [];
			for (const entry of value.split(',')) {
				const parsed = /^(.+):([^:]+)$/.exec(entry);
				if (!parsed) return `has \`late=\` entry \`${entry}\`, not \`<leg>:<state>\``;
				if (!LATE_STATES.has(parsed[2]))
					return `has \`late=\` entry \`${entry}\`, whose state is not one of ${[...LATE_STATES].join(', ')}`;
				legs.push(parsed[1]);
			}
			return sortLegs('late', COVERAGE_LEGS, legs, unknown);
		},
	],
	[
		// Closed, unlike the leg lists: the segment's presence clears a blocked `domain`, so a label this
		// check does not know must not release that hold.
		'adjudicated',
		(value) => {
			const labels = value.split(',');
			const outside = labels.find((label) => !ADJUDICATOR_LABELS.has(label));
			if (outside !== undefined)
				return `names \`${outside}\` in \`adjudicated=\`, which takes only ${[...ADJUDICATOR_LABELS].join(', ')}`;
			return new Set(labels).size === labels.length ? '' : 'repeats a label in `adjudicated=`';
		},
	],
	[
		'blocked',
		(value, unknown) => {
			const legs = [];
			for (const entry of value.split(',')) {
				const parsed = BLOCKED_ENTRY.exec(entry);
				if (!parsed) return `has \`blocked=\` entry \`${entry}\`, not \`<leg>(<reason>)\``;
				legs.push(parsed[1]);
			}
			return sortLegs('blocked', BLOCKED_LEGS, legs, unknown);
		},
	],
	['declined', legList('declined', DECLINED_LEGS)],
	[
		'urgency',
		(value) =>
			/^(?:fast|urgent)$/.test(value)
				? ''
				: `has \`urgency=${value}\`, not fast or urgent (the helper omits the segment at normal urgency)`,
	],
	['rounds', positive('rounds')],
	['full', positive('full')],
]);
const URGENCIES_READY_WHILE_PENDING = new Set(['fast', 'urgent']);
export const PENDING_FIX =
	'run the pre-push CLI with `--fold-late` (`--wait-late` while the leg still runs), which folds it and updates the PR body, or run another review round and re-materialize the footer with `pr-body-review-need.mjs --write`; a late leg that self-folds updates the PR body itself';
const ORDER = [...SEGMENTS.keys()];
const FIELD = 'Review-Coverage: ';
const COVERAGE_LINE = /^[ \t]*(?:<sub>[ \t]*)?Review-Coverage:/i;

function readCoverageFooter(line) {
	const fail = (problem) => ({ problem, segments: new Map(), unknown: [] });
	let field = line.replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
	const opened = field.startsWith('<sub>');
	const closed = field.endsWith('</sub>');
	if (opened !== closed) return fail(`has an unpaired \`${opened ? '<sub>' : '</sub>'}\``);
	if (opened) field = field.slice('<sub>'.length, -'</sub>'.length);
	if (!field.startsWith(FIELD)) return fail(`does not begin \`${FIELD.trim()}\` followed by one space`);
	const pins = field.split('@').length - 1;
	if (pins === 0) return fail('has no trailing ` @ <sha>` pin');
	if (pins > 1) return fail(`carries ${pins} \`@\` pins where the helper writes one, at the end`);
	const [segmentText, sha] = field.slice(FIELD.length).split(' @ ');
	if (sha === undefined) return fail('does not separate its pin as ` @ <sha>`');
	if (!/^[0-9a-f]{12}$/.test(sha)) return fail(`is pinned to \`${sha}\`, not a 12-character lowercase hex sha`);
	const segments = segmentText.split('; ').map((segment) => {
		const split = segment.indexOf('=');
		return split < 0 ? [segment, undefined] : [segment.slice(0, split), segment.slice(split + 1)];
	});
	let previous = -1;
	const extensions = [];
	for (const [key, value] of segments) {
		const position = ORDER.indexOf(key);
		if (value === undefined || (position < 0 && !EXTENSION_KEY.test(key)))
			return fail(`has segment \`${key}\` the helper does not write`);
		if (position < 0) {
			if (extensions.includes(key)) return fail(`repeats \`${key}=\``);
			if (!EXTENSION_VALUE.test(value))
				return fail(
					`has segment \`${key}\` this check does not know, whose value is not made of a-z, 0-9 and \`._:,()+-\``
				);
			extensions.push(key);
			continue;
		}
		if (extensions.length)
			return fail(
				`has segment \`${extensions[0]}\` before \`${key}=\`; a segment this check does not know may only follow the ones it does`
			);
		if (position === previous) return fail(`repeats \`${key}=\``);
		if (position < previous)
			return fail(`has \`${key}=\` after \`${ORDER[previous]}=\`; the helper writes ${ORDER.join(', ')} in that order`);
		previous = position;
	}
	for (const required of ['authored', 'ran', 'rounds'])
		if (!segments.some(([key]) => key === required)) return fail(`has no \`${required}=\` segment`);
	const unknown = [];
	for (const [key, value] of segments) {
		const problem = SEGMENTS.get(key)?.(value, unknown);
		if (problem) return fail(problem);
	}
	unknown.push(...extensions.map((key) => `segment \`${key}=\``));
	return { problem: '', segments: new Map(segments), unknown };
}

// The vendored scorer reads only these three segments. Handing it the validated known legs, rather
// than the raw line, keeps its prose fallback from giving an unknown leg such as `gemini-bot` a family.
const scoredLine = (segments) => {
	const ran = segments.get('ran') === 'none' ? [] : segments.get('ran').split(',');
	const known = ran.filter((leg) => COVERAGE_LEGS.has(leg));
	return `${FIELD}authored=${segments.get('authored')}; ran=${known.join(',') || 'none'}; rounds=${segments.get('rounds')}`;
};

export const coverageFooterProblem = (line) => readCoverageFooter(line).problem;

/** `pass` in the return value already accounts for report versus enforce mode. */
export function evaluateCiCoverage(pr, { mode = 'report', required = COVERAGE_REQUIRED, easy = {} } = {}) {
	const body = String(pr?.body ?? '');
	// reviewGate.mjs is a vendored byte-identical copy and does not blank fenced blocks.
	const prose = stripFencedBlocks(body);
	const proseLines = prose.split('\n');
	const footerIndex = proseLines.findLastIndex((line) => COVERAGE_LINE.test(line));
	// The LAST footer, matching the review-need read below: a body that appended a fresh round above
	// or below an older one must be scored on the current line, and `structuredCoverage` takes a
	// non-global exec, so it is handed that line rather than the whole body. The grammar reads the
	// unmasked line: masking blanks a trailing `<!-- -->` or inline code the helper never writes.
	const hasFooter = footerIndex >= 0;
	const footerRead = hasFooter
		? readCoverageFooter(body.replace(/\r\n?/g, '\n').split('\n')[footerIndex])
		: { problem: '', segments: new Map(), unknown: [] };
	const grammarProblem = footerRead.problem;
	const structured = !hasFooter
		? null
		: structuredCoverage(grammarProblem ? proseLines[footerIndex] : scoredLine(footerRead.segments));
	// Report what is enforced: the summary and the gate must not read different lines, so a footer
	// too broken to parse reports nothing rather than falling back to an earlier one.
	const { count, families } = hasFooter ? (structured ?? { count: 0, families: [] }) : reportedCrossModelReviews(prose);
	// Only the receipt-derived footer is enforceable. Prose is written from memory, and cannot
	// exclude the authoring family when the body carries no generator signature.
	//
	// A footer with no recognized `authored=` cannot exclude that family either, so `ran=claude,codex`
	// would score two on a Claude-authored PR. Materialized footers always carry it.
	const enforceable = structured?.generator && !grammarProblem ? structured.count : 0;
	// A validated completion clears historical blocked adjudication. Without one, a blocked domain
	// fails regardless of outside coverage; `declined=` is a policy choice and does not fail.
	const adjudicatorBlocked = footerRead.segments.has('adjudicated')
		? ''
		: ((footerRead.segments.get('blocked') ?? '')
				.split(',')
				.map((entry) => BLOCKED_ENTRY.exec(entry))
				.find((parsed) => parsed?.[1] === 'domain')?.[2] ?? '');
	// `pending=` is the older form the helper still writes beside `late=`; either one marks the leg pending.
	const pendingLegs = [
		...new Set([
			...(footerRead.segments.get('pending')?.split(',') ?? []),
			...(footerRead.segments.get('late') ?? '')
				.split(',')
				.filter((entry) => entry.endsWith(':pending'))
				.map((entry) => entry.slice(0, -':pending'.length)),
		]),
	].filter((leg) => GATING_LEGS.has(leg));
	const unknownNotice = footerRead.unknown.length
		? `the \`Review-Coverage:\` footer names ${footerRead.unknown.join(', ')}, which this check does not know: not counted toward coverage and holding nothing; the legs it knows are scored as usual`
		: '';
	const urgency = footerRead.segments.get('urgency') ?? 'normal';
	const plural = count === 1 ? 'review' : 'reviews';
	const reported = `${count} cross-model ${plural} reported${families.length ? ` (${families.join(', ')})` : ''}`;
	const coverage = count >= required ? reported : `${reported} — policy asks for ${required}`;

	// The coverage footer's own values must not read as another field; the placeholder keeps a field
	// label on the line above from joining a value on the line below.
	const fieldText = proseLines.map((line) => (COVERAGE_LINE.test(line) ? '\0' : line)).join('\n');
	const lastFooter = (field, value) =>
		[
			...fieldText.matchAll(
				new RegExp(`${field}:\\s*(${value})(?:(?:(?!${field}:)[^@\\n])*@\\s*([0-9a-f]{6,40}))?`, 'gi')
			),
		].at(-1);
	// The format check's grammar (evaluatePrFormat.mjs): `@` may appear inside the `(detail)`.
	const attention = [
		...fieldText.matchAll(
			/Review-Attention:\s*((?:skim|read|study|deep)\s+~\d+m)(?:\s+\([^)\n]*\))?(?:\s*@\s*([0-9a-f]{6,40}))?/gi
		),
	].at(-1);
	const field = attention ? 'Review-Attention' : 'Human-Review-Need';
	const footer = attention ?? lastFooter(field, '\\d+');
	const head = String(pr?.head?.sha ?? '').toLowerCase();
	// Reported, never enforced: the question is whether two outside models looked at this change,
	// not whether the footer was re-materialized after the last amend.
	const footerNote = !footer
		? 'no Review-Attention (or legacy Human-Review-Need) footer'
		: !footer[2]
			? `${field}: ${footer[1]} @ unpinned sha`
			: head.startsWith(footer[2].toLowerCase())
				? `${field}: ${footer[1]} @ head`
				: `${field} footer is stale (reviewed @ ${footer[2].slice(0, 7)}, head is ${head.slice(0, 7)})`;

	const pendingList = pendingLegs.map((leg) => `\`${leg}\``).join(', ');
	const classification = classifyPullRequest(pr);
	const waiver = easyDiffWaiver(pr, easy);
	const aiAuthored = isAiAuthored(prose);
	// Waives ONE leg, not "all but one": a consumer asking for three still gets two.
	const easyWaived =
		waiver.waived && !adjudicatorBlocked && !pendingLegs.length && enforceable >= Math.max(1, required - 1);
	const easyNeedsFold =
		waiver.waived &&
		!adjudicatorBlocked &&
		pendingLegs.length > 0 &&
		enforceable >= Math.max(1, required - 1) &&
		enforceable < required;
	const pendingHeld = pendingLegs.length > 0 && (!URGENCIES_READY_WHILE_PENDING.has(urgency) || easyNeedsFold);
	const compliant = enforceable >= required && !adjudicatorBlocked && !pendingHeld;
	const exempt =
		classification.exempt ||
		(classification.draft
			? `draft — checked again at ready-for-review${pendingLegs.length ? `; late review leg ${pendingList} ${pendingHeld ? 'must be adjudicated first' : `is still pending; \`urgency=${urgency}\` does not hold ready-for-review on it`}` : ''}`
			: '') ||
		(!aiAuthored ? 'not AI-authored — coverage is reported, not required' : '') ||
		(easyWaived ? `Complexity: easy on a ${waiver.lines}-line diff — one outside review is enough` : '');
	const pass = mode !== 'enforce' || Boolean(exempt) || compliant;
	const proseNote = !hasFooter
		? count > 0
			? '; coverage is prose-only — only the `Review-Coverage:` footer is counted for enforcement'
			: ''
		: grammarProblem
			? `; the \`Review-Coverage:\` footer ${grammarProblem}, which the helper never writes (a hand edit, or a helper older than this check), so it counts 0 toward enforcement — re-materialize it with a current \`pr-body-review-need.mjs --write\`; if a current helper wrote it, this check's grammar is behind the helper and needs the new value`
			: !structured.generator
				? '; the `Review-Coverage:` footer names no `authored=` family, so it cannot exclude the authoring model and is not counted'
				: '';
	const easyNote =
		waiver.claimed && !waiver.waived
			? `; \`Complexity: easy\` does not waive here — ${waiver.reason}`
			: easyNeedsFold && !exempt
				? '; `Complexity: easy` does not waive while a late review leg is pending, at any urgency'
				: '';
	const adjudicationNote = adjudicatorBlocked
		? `; the Harper adjudicator (\`domain\`) is blocked (${adjudicatorBlocked}) in every round, so no outside finding was adjudicated — rerun the pre-push review until \`domain\` completes and re-materialize the footer`
		: '';
	const pendingNote =
		pendingHeld && !exempt
			? `; late review leg ${pendingList} is still pending in the \`Review-Coverage:\` footer, so its findings are not adjudicated yet — ${PENDING_FIX}`
			: '';
	const lateNotice =
		pendingLegs.length && compliant && !exempt
			? `late review leg ${pendingList} is still pending, so its findings are not adjudicated yet; \`urgency=${urgency}\` lets a ready PR pass before the leg folds`
			: '';
	const summary = exempt
		? `exempt: ${exempt}`
		: adjudicatorBlocked
			? `${coverage}; adjudication blocked`
			: pendingHeld
				? `${coverage}; late review leg pending`
				: coverage;
	return {
		pass,
		exempt,
		compliant,
		count,
		families,
		aiAuthored,
		adjudicatorBlocked,
		pendingLegs,
		pendingHeld,
		urgency,
		lateNotice,
		unknownNotice,
		summary,
		detail: `${coverage}; ${footerNote}${easyNote}${proseNote}${adjudicationNote}${pendingNote}${lateNotice ? `; ${lateNotice}` : ''}${unknownNotice ? `; ${unknownNotice}` : ''}`,
	};
}
