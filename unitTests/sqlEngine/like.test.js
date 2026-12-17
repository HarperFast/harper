'use strict';

const assert = require('assert');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const alasql = require('alasql');
const { compileExpr } = require('#src/sqlEngine/expressions/compile');
const { caseFoldClass, tokenizeLike } = require('#src/sqlEngine/expressions/like');
const { whereToConditions } = require('#src/sqlEngine/optimizer/whereToConditions');
const { ROW_MATCH } = require('#src/resources/search');
const { normalizeStatement } = require('#src/sqlEngine/parser/normalizer');
const { EngineRuntimeError, EngineUnsupportedError } = require('#src/sqlEngine/errors');
const { ClientError } = require('#src/utility/errors/hdbError');
require('#src/sqlTranslator/alasqlFunctionImporter').default(alasql);

function likeExpr(pattern, escape, negated = false) {
	const expr = {
		kind: 'like',
		expr: { kind: 'column', name: 'v' },
		pattern: { kind: 'literal', value: pattern, sqlType: 'string' },
		negated,
	};
	if (escape !== undefined) expr.escape = escape;
	return expr;
}

function v2Like(pattern, value, escape) {
	return compileExpr(likeExpr(pattern, escape)).eval({ v: value });
}

// The v2 matcher before #1930: the parity oracle where it was not wrong.
function regexLike(pattern, value) {
	let r = '^';
	for (const ch of pattern) {
		if (ch === '%') r += '.*';
		else if (ch === '_') r += '.';
		else if (/[\\^$+?.()|{}[\]]/.test(ch)) r += '\\' + ch;
		else r += ch;
	}
	return new RegExp(r + '$').test(value);
}

// `_` matches any one code unit, line terminators included, as in both engines.
function dpLike(pattern, value, escape, caseInsensitive = false) {
	if (caseInsensitive) {
		pattern = pattern.toLowerCase();
		value = value.toLowerCase();
	}
	const tokens = [];
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === escape) tokens.push({ literal: pattern[++i] });
		else if (ch === '%' || ch === '_') tokens.push(ch);
		else tokens.push({ literal: ch });
	}
	let row = [true];
	for (let j = 1; j <= value.length; j++) row.push(false);
	for (const token of tokens) {
		const next = [token === '%' && row[0]];
		for (let j = 1; j <= value.length; j++) {
			if (token === '%') next.push(next[j - 1] || row[j]);
			else if (token === '_') next.push(row[j - 1]);
			else next.push(row[j - 1] && value[j - 1] === token.literal);
		}
		row = next;
	}
	return row[value.length];
}

function randomString(next, alphabet, maxLength) {
	let text = '';
	const length = next() % (maxLength + 1);
	for (let i = 0; i < length; i++) text += alphabet[next() % alphabet.length];
	return text;
}

function seededRandom(seed) {
	let state = seed;
	return () => {
		state = (state * 1103515245 + 12345) & 0x7fffffff;
		return state >> 8;
	};
}

// Each piece is [pattern text, legacy only, accepts], with no `accepts` for `%`.
function piecesLike(pieces, value) {
	let row = [true, ...Array(value.length).fill(false)];
	for (const [, , accepts] of pieces) {
		const next = [!accepts && row[0]];
		for (let j = 1; j <= value.length; j++) {
			next.push(accepts ? row[j - 1] && accepts(value[j - 1]) : next[j - 1] || row[j]);
		}
		row = next;
	}
	return row[value.length];
}

const NONCHARACTERS = ['\uffff', '\ufffe'];
for (let code = 0xfdd0; code <= 0xfdef; code++) NONCHARACTERS.push(String.fromCharCode(code));
// Split the noncharacters by index bit, so no two of them are treated alike by every class (QA SF-86).
const SPLITTING_UNITS = Array.from({ length: 6 }, (_, bit) => NONCHARACTERS.filter((_, i) => (i >> bit) & 1).join(''));
const SPLITTING_CLASSES = SPLITTING_UNITS.map((units) => `[a${units}]`).join('');

const PARITY_PATTERNS = [
	'',
	'%',
	'%%',
	'_',
	'__',
	'x',
	'%x',
	'x%',
	'%x%',
	'_x_',
	'x_',
	'_x',
	'a%c',
	'a_c',
	'%a%c%',
	'a%%c',
	'%a_c%',
	'ab%bc',
	'%a%a',
	'a.c',
	'a+c',
	'a?',
	'a(c)',
	'a[b]c',
	'a$c',
	'a^c',
	'a\\c',
	'a{2}',
	'a|b',
	'ABC',
	'abc',
	'%.%',
	'x%x',
	'x_x',
];
const PARITY_VALUES = [
	'',
	'a',
	'x',
	'xx',
	'ax',
	'xa',
	'axa',
	'xax',
	'abc',
	'ABC',
	'aac',
	'abbc',
	'abc_bc',
	'a.c',
	'abc.',
	'a+c',
	'a?',
	'a(c)',
	'a[b]c',
	'a$c',
	'a^c',
	'a\\c',
	'a{2}',
	'aa',
	'a|b',
	'x_x',
	'x%x',
	'xyzx',
];

describe('sqlEngine LIKE matcher (v2)', () => {
	it('matches exactly what the previous regex matcher matched for ordinary patterns, on values without line terminators', () => {
		for (const pattern of PARITY_PATTERNS) {
			for (const value of PARITY_VALUES) {
				assert.strictEqual(v2Like(pattern, value), regexLike(pattern, value), `${value} LIKE ${pattern}`);
			}
		}
	});

	it('agrees with a dynamic-programming reference on random patterns, with and without ESCAPE', () => {
		const next = seededRandom(1930);
		for (let i = 0; i < 4000; i++) {
			const escape = i % 2 ? '!' : undefined;
			let pattern = randomString(next, escape ? 'ab%_!' : 'ab%_', 7);
			if (escape && /(^|[^!])(!!)*!$/.test(pattern)) pattern += 'a';
			const value = randomString(next, 'ab%_!', 7);
			assert.strictEqual(v2Like(pattern, value, escape), dpLike(pattern, value, escape), `${value} LIKE ${pattern}`);
		}
	});

	it('agrees with the reference on values and patterns holding line terminators, on both engines', () => {
		const next = seededRandom(3936);
		for (let i = 0; i < 6000; i++) {
			const escape = i % 3 === 0 ? '!' : undefined;
			let pattern = randomString(next, escape ? 'a%___\n!' : 'aA%___\n\r', 12);
			if (escape && /(^|[^!])(!!)*!$/.test(pattern)) pattern += 'a';
			const value = randomString(next, 'aaA\n\r\u2028_', 16);
			const label = `${JSON.stringify(value)} LIKE ${JSON.stringify(pattern)}`;
			assert.strictEqual(v2Like(pattern, value, escape), dpLike(pattern, value, escape), label);
			const legacy =
				escape === undefined ? alasql.utils.like(pattern, value) : alasql.utils.like(pattern, value, escape);
			assert.strictEqual(legacy, dpLike(pattern, value, escape, true), `legacy ${label}`);
		}
	});

	it('agrees with the reference on wide segments mixing _, line terminators, classes and noncharacters', () => {
		// [pattern text, legacy only, accepts]
		const PIECES = [
			['%', false, null],
			['_', false, () => true],
			['a', false, (c) => c === 'a'],
			['\n', false, (c) => c === '\n'],
			['\r', false, (c) => c === '\r'],
			['[^a]', true, (c) => c !== 'a'],
			['[a\n]', true, (c) => c === 'a' || c === '\n'],
			['[^\uffff]', true, (c) => c !== '\uffff'],
			['\uffff', false, (c) => c === '\uffff'],
			['\ufffe', false, (c) => c === '\ufffe'],
		];
		const next = seededRandom(2028);
		const ALPHABET = 'aaaaab\n\n\r\uffff\ufffe';
		const sample = (accepts) => {
			for (;;) {
				const char = ALPHABET[next() % ALPHABET.length];
				if (accepts(char)) return char;
			}
		};
		for (let i = 0; i < 3000; i++) {
			const legacy = i % 2 === 1;
			const pieces = [PIECES[0]];
			for (let n = 1 + (next() % 6); n > 0; n--) {
				const piece = PIECES[1 + (next() % (PIECES.length - 1))];
				if (piece[1] && !legacy) continue;
				const ones = next() % 2 ? next() % 8 : 60 + (next() % 20);
				for (let k = piece[0] === '_' ? ones : 1 + (next() % 3); k > 0; k--) pieces.push(piece);
			}
			pieces.push(PIECES[0]);
			if (next() % 3 === 0) pieces.splice(1 + (next() % (pieces.length - 2)), 0, PIECES[0]);
			const pattern = pieces.map(([text]) => text).join('');
			// Mostly a match with up to two characters changed, so the search moves past near misses.
			let value = randomString(next, ALPHABET, 20);
			for (const [, , accepts] of pieces) value += accepts ? sample(accepts) : randomString(next, ALPHABET, 6);
			for (let n = i % 4 === 0 ? 0 : next() % 3; n > 0; n--) {
				const at = next() % value.length;
				value = value.slice(0, at) + ALPHABET[next() % ALPHABET.length] + value.slice(at + 1);
			}
			const label = `${JSON.stringify(value)} LIKE ${JSON.stringify(pattern)}`;
			const actual = legacy ? alasql.utils.like(pattern, value) : v2Like(pattern, value);
			assert.strictEqual(actual, piecesLike(pieces, value), (legacy ? 'legacy ' : 'v2 ') + label);
		}
	});

	it('matches any one code unit with _, in every segment position, on both engines', () => {
		for (const like of [v2Like, (pattern, value) => alasql.utils.like(pattern, value)]) {
			for (const terminator of ['\n', '\r', '\u2028', '\u2029']) {
				assert.strictEqual(like('a_b', `a${terminator}b`), true);
				assert.strictEqual(like('_%', terminator), true);
				assert.strictEqual(like('%_', terminator), true);
				assert.strictEqual(like('%_%', terminator), true);
			}
			assert.strictEqual(like('a_b', 'a\r\nb'), false);
			assert.strictEqual(like('a__b', 'a\r\nb'), true);
			assert.strictEqual(like('a_b', 'a\ud83d\ude00b'), false);
			assert.strictEqual(like('a__b', 'a\ud83d\ude00b'), true);
			assert.strictEqual(like('a_b', 'a\ud83db'), true);
			assert.strictEqual(like('___', 'ab'), false);
			assert.strictEqual(like('___', 'a\nb'), true);
			assert.strictEqual(like('%__%__', 'abc'), false);
			assert.strictEqual(like('%__%__', 'abcd'), true);
			assert.strictEqual(like('%__%a', 'aa'), false);
			assert.strictEqual(like('__%__%__', 'abcde'), false);
			assert.strictEqual(like('__%__%__', 'abcdef'), true);
			const run = '_'.repeat(70);
			assert.strictEqual(like('%a%' + run + '%b', 'xa' + '\n'.repeat(70) + 'b'), true);
			assert.strictEqual(like('%a%' + run + '%b', 'xa' + '\n'.repeat(69) + 'b'), false);
			assert.strictEqual(like('%\n' + run + '\n%', 'a\n' + 'b\n'.repeat(35) + '\n'), true);
			assert.strictEqual(like('%\n' + run + '\n%', 'a\n' + 'b\n'.repeat(35) + 'c'), false);
		}
		assert.strictEqual(v2Like('a!_b', 'a\nb', '!'), false);
		assert.strictEqual(alasql.utils.like('a!_b', 'a\nb', '!'), false);
	});

	it('keeps line terminators and noncharacters in the value distinct from those in the pattern', () => {
		const run = '_'.repeat(70);
		const a = 'a'.repeat(70);
		assert.strictEqual(v2Like('%' + run + '\n%', a + '\r'), false);
		assert.strictEqual(v2Like('%' + run + '\n%', a + '\n'), true);
		assert.strictEqual(v2Like('%\n' + run + '%', '\uffff' + a), false);
		assert.strictEqual(alasql.utils.like('%[^\uffff]' + run + '%', '\uffff' + a), false);
		assert.strictEqual(alasql.utils.like('%[^\uffff]' + run + '%', '\n' + a), true);
		assert.strictEqual(alasql.utils.like('%[b\n]' + run + '%', '\r' + a), false);
		// Past 64 `_`, legacy matches `_` against a placeholder noncharacter, which the value may hold.
		for (const like of [v2Like, (pattern, value) => alasql.utils.like(pattern, value)]) {
			assert.strictEqual(like('%a' + run + '%', 'a' + '\uffff'.repeat(70)), true);
			// The match starts in the first search window and ends in the second: 4 x 70 = 280.
			const straddling = 'x'.repeat(245) + 'a' + '\uffff'.repeat(68) + 'b';
			assert.strictEqual(like('%a' + '_'.repeat(68) + 'b%', straddling + 'yz'), true);
			assert.strictEqual(like('%a' + '_'.repeat(68) + 'b%', straddling.slice(0, -1) + 'c' + 'yz'), false);
			for (const ones of [64, 65]) {
				const value = 'a' + '\uffff'.repeat(ones) + 'b';
				assert.strictEqual(like('a' + '_'.repeat(ones) + 'b', value), true);
				assert.strictEqual(like('a' + '_'.repeat(ones) + 'b%', value), true);
				assert.strictEqual(like('%a' + '_'.repeat(ones) + 'b', value), true);
				assert.strictEqual(like('%a' + '_'.repeat(ones) + 'c', value), false);
			}
			assert.strictEqual(like('%a' + run + '\uffff%', 'a' + '\ufffe'.repeat(71)), false);
			assert.strictEqual(like('%a' + run + '\uffff%', 'a' + '\ufffe'.repeat(70) + '\uffff'), true);
			// A literal in another segment rules a placeholder out as well.
			assert.strictEqual(like('%\ufffe%a' + run + 'b', '\ufffe' + 'a' + '\uffff'.repeat(70) + 'b'), true);
			assert.strictEqual(like('%\ufffe%a' + run + '\uffff', '\ufffe' + 'a' + '\ufffe'.repeat(71)), false);
		}
		assert.strictEqual(alasql.utils.like('%[^\uffff]' + run + '%', '\ufffe' + '\uffff'.repeat(70)), true);
		assert.strictEqual(alasql.utils.like('%[\ufffe]%a' + run + 'b', '\ufffe' + 'a' + '\ufdd0'.repeat(70) + 'b'), true);
		// With every noncharacter a literal, the placeholder comes from the Private Use Area.
		const all = NONCHARACTERS.join('');
		for (const tail of ['', '\uffff', 'B']) {
			const value = all + 'a' + (all + '\uf8ff\uf8fe').repeat(3).slice(0, 70) + tail;
			assert.strictEqual(alasql.utils.like('%' + all + '%a' + run + 'b%', value), tail === 'B');
			assert.strictEqual(alasql.utils.like('%' + all + '%a' + run + '%', value), true);
		}
	});

	it('honors ESCAPE for %, _, the escape itself, and an ordinary character', () => {
		assert.strictEqual(v2Like('t0!%', 't0%', '!'), true);
		assert.strictEqual(v2Like('t0!%', 't0!z', '!'), false);
		assert.strictEqual(v2Like('t0!%', 't0', '!'), false);
		assert.strictEqual(v2Like('t!_0', 't_0', '!'), true);
		assert.strictEqual(v2Like('t!_0', 'tx0', '!'), false);
		assert.strictEqual(v2Like('%!_%', 'a_b', '!'), true);
		assert.strictEqual(v2Like('%!_%', 'ab', '!'), false);
		assert.strictEqual(v2Like('a!!b', 'a!b', '!'), true);
		assert.strictEqual(v2Like('!a', 'a', '!'), true);
		assert.strictEqual(v2Like('100%%', '100%', '%'), true);
		assert.strictEqual(v2Like('100%%', '100abc', '%'), false);
	});

	it('keeps NULL three-valued and coerces non-string values as before', () => {
		assert.strictEqual(compileExpr(likeExpr('a%', undefined, true)).eval({ v: null }), null);
		assert.strictEqual(compileExpr(likeExpr('a%')).eval({}), null);
		assert.strictEqual(v2Like('12%', 12345), true);
		assert.strictEqual(compileExpr(likeExpr('12%', undefined, true)).eval({ v: 12345 }), false);
	});

	it('treats * as a literal and lets % and _ match line terminators, as legacy does', () => {
		assert.strictEqual(v2Like('a*', 'a*'), true);
		assert.strictEqual(v2Like('a*', 'aaa'), false);
		assert.strictEqual(v2Like('a*', ''), false);
		assert.strictEqual(v2Like('a%b', 'a\nb'), true);
		assert.strictEqual(v2Like('a%b', 'a\u2028b'), true);
		assert.strictEqual(v2Like('a_b', 'a\nb'), true);
		assert.strictEqual(v2Like('a__b', 'a\r\nb'), true);
	});

	it('matches a segment of exactly 10,000 characters between wildcards', () => {
		const run = 'a'.repeat(9_998) + 'b_';
		assert.strictEqual(v2Like('%' + run + '%', 'x' + 'a'.repeat(9_999) + 'bzq'), true);
		assert.strictEqual(v2Like('%' + run + '%', 'x' + 'a'.repeat(9_999) + 'cz'), false);
		assert.strictEqual(v2Like(run + '%', 'a'.repeat(9_998) + 'bz'), true);
		assert.strictEqual(v2Like('_'.repeat(10_000), 'x'.repeat(10_000)), true);
		assert.strictEqual(v2Like('%' + 'a'.repeat(10_000) + '%', 'x' + 'a'.repeat(10_000)), true);
		assert.strictEqual(v2Like('!%'.repeat(10_000), '%'.repeat(10_000), '!'), true);
		assert.strictEqual(alasql.utils.like('%' + 'Ab'.repeat(5_000) + '%', 'x' + 'aB'.repeat(5_000)), true);
		assert.strictEqual(alasql.utils.like('%' + '[ab]'.repeat(10_000) + '%', 'x' + 'ab'.repeat(5_000)), true);
	});

	it('rejects a segment wider than 10,000 characters on both engines', () => {
		const tooWide = (error) => error instanceof ClientError && error.statusCode === 400 && /10000/.test(error.message);
		for (const pattern of [
			'%' + '_'.repeat(10_001) + 'c%',
			'%' + 'a'.repeat(10_000) + '_b%',
			'a'.repeat(10_001) + '%',
			'%' + 'a'.repeat(10_001),
			'_'.repeat(10_001),
			'%' + '!%'.repeat(10_001) + '%',
		]) {
			assert.throws(() => tokenizeLike(pattern, '!'), tooWide);
			assert.throws(() => v2Like(pattern, 'a', '!'), tooWide);
			assert.throws(() => alasql.utils.like(pattern, 'a', '!'), tooWide);
		}
		assert.throws(() => alasql.utils.like('%' + '[ab]'.repeat(10_001) + '%', 'a'), tooWide);
		assert.strictEqual(v2Like(('a'.repeat(10_000) + '%').repeat(3), 'a'.repeat(30_000)), true);
		assert.strictEqual(alasql.utils.like(('a'.repeat(10_000) + '%').repeat(3), 'a'.repeat(30_000)), true);
	});

	it('is case-sensitive', () => {
		assert.strictEqual(v2Like('abc', 'ABC'), false);
		assert.strictEqual(v2Like('%B%', 'abc'), false);
	});

	it('re-tokenizes a column-valued pattern only when it changes', () => {
		const like = compileExpr({
			kind: 'like',
			expr: { kind: 'column', name: 'v' },
			pattern: { kind: 'column', name: 'p' },
			escape: '!',
			negated: false,
		});
		assert.strictEqual(like.eval({ v: 't0%', p: 't0!%' }), true);
		assert.strictEqual(like.eval({ v: 't0!z', p: 't0!%' }), false);
		assert.strictEqual(like.eval({ v: 't0!z', p: 't0%' }), true);
		assert.strictEqual(like.eval({ v: 't0!z', p: null }), null);
		assert.throws(() => like.eval({ v: 'x', p: 'x!' }), EngineRuntimeError);
	});
});

describe('sqlEngine LIKE index conditions', () => {
	const ATTRS = [{ name: 'v', type: 'String', indexed: true }];
	const condition = (pattern, escape) => whereToConditions(likeExpr(pattern, escape), ATTRS).conditions[0];

	for (const type of ['Int', 'Float', 'Boolean', 'Date', 'Any', 'array', 'ID', undefined]) {
		it(`leaves ${type ?? 'untyped'} LIKE patterns residual, including exact and empty patterns`, () => {
			for (const pattern of ['05%', '%5', '%0%', '0105', '', '%']) {
				const expr = likeExpr(pattern);
				const result = whereToConditions(expr, [{ name: 'v', indexed: true, type }]);
				assert.deepStrictEqual(result.conditions, [], pattern);
				assert.strictEqual(result.residual, expr, pattern);
			}
		});
	}
	it('does not rewrite LIKE without schema metadata or inside an unsafe OR', () => {
		const expr = likeExpr('05%');
		assert.strictEqual(whereToConditions(expr).residual, expr);
		const or = { kind: 'logical', op: 'or', args: [expr, { ...expr, expr: { kind: 'column', name: 's' } }] };
		const attrs = [...ATTRS, { name: 's', type: 'Int', indexed: true }];
		assert.strictEqual(whereToConditions(or, attrs).residual, or);
	});

	it('maps unescaped shapes exactly as before', () => {
		assert.deepStrictEqual(condition('ab%'), { attribute: 'v', comparator: 'starts_with', value: 'ab' });
		assert.deepStrictEqual(condition('%ab'), { attribute: 'v', comparator: 'ends_with', value: 'ab' });
		assert.deepStrictEqual(condition('%ab%'), { attribute: 'v', comparator: 'contains', value: 'ab' });
		assert.deepStrictEqual(condition('ab'), { attribute: 'v', comparator: 'equals', value: 'ab' });
		assert.deepStrictEqual(condition('%'), { attribute: 'v', comparator: 'contains', value: '' });
		assert.deepStrictEqual(condition('%%'), { attribute: 'v', comparator: 'contains', value: '' });
		for (const pattern of ['a_b%', '%a%b', 'a%b', '%%a', '_'])
			assert.strictEqual(condition(pattern), undefined, pattern);
	});

	it('builds the index condition from the unescaped literal', () => {
		assert.deepStrictEqual(condition('t0!%', '!'), { attribute: 'v', comparator: 'equals', value: 't0%' });
		assert.deepStrictEqual(condition('t0!%%', '!'), { attribute: 'v', comparator: 'starts_with', value: 't0%' });
		assert.deepStrictEqual(condition('%!_x', '!'), { attribute: 'v', comparator: 'ends_with', value: '_x' });
		assert.deepStrictEqual(condition('%a!!b%', '!'), { attribute: 'v', comparator: 'contains', value: 'a!b' });
		assert.deepStrictEqual(condition('100%%', '%'), { attribute: 'v', comparator: 'equals', value: '100%' });
		assert.strictEqual(condition('t!_%_', '!'), undefined);
	});
});

describe('sqlEngine LIKE ESCAPE normalization', () => {
	const where = (sql) => normalizeStatement(alasql.parse(sql).statements[0], 'select').where;

	it('carries the ESCAPE character into the IR', () => {
		const like = where("SELECT id FROM dev.t WHERE ip LIKE 't0!%' ESCAPE '!'");
		assert.strictEqual(like.kind, 'like');
		assert.strictEqual(like.escape, '!');
		assert.strictEqual(where("SELECT id FROM dev.t WHERE ip NOT LIKE 't0!%' ESCAPE '!'").escape, '!');
		assert.strictEqual(where("SELECT id FROM dev.t WHERE ip LIKE 't0%'").escape, undefined);
	});

	it('rejects an ESCAPE that is not one character, and a pattern ending in the escape, without fallback', () => {
		for (const sql of [
			"SELECT id FROM dev.t WHERE ip LIKE 't0!%' ESCAPE '!!'",
			"SELECT id FROM dev.t WHERE ip LIKE 't0%' ESCAPE ''",
			"SELECT id FROM dev.t WHERE ip LIKE 't0!' ESCAPE '!'",
			"SELECT id FROM dev.t WHERE ip NOT LIKE 't0!' ESCAPE '!'",
		]) {
			assert.throws(
				() => where(sql),
				(error) => error instanceof EngineRuntimeError && error.statusCode === 400,
				sql
			);
		}
		assert.throws(() => where("SELECT id FROM dev.t WHERE ip LIKE 't0!%' ESCAPE ip"), EngineUnsupportedError);
	});
});

<<<<<<< HEAD
describe('legacy alasql LIKE', () => {
=======
describe('sqlEngine ILIKE', () => {
	const ilikeExpr = (pattern, escape, negated = false) => ({
		...likeExpr(pattern, escape, negated),
		caseInsensitive: true,
	});
	const ATTRS = [{ name: 'v', type: 'String', indexed: true }];
	const where = (sql) => normalizeStatement(parseSql(sql).statements[0], 'select').where;
	const regExpEqual = (a, b) => new RegExp('^' + a.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&') + '$', 'i').test(b);

	it('normalizes ILIKE, NOT ILIKE, ~~* and !~~* to a case-insensitive like, and LIKE, ~~ and !~~ to a case-sensitive one', () => {
		for (const [op, negated, caseInsensitive] of [
			['ILIKE', false, true],
			['ilike', false, true],
			['~~*', false, true],
			['NOT ILIKE', true, true],
			['not\n\tIlike', true, true],
			['!~~*', true, true],
			['LIKE', false, undefined],
			['~~', false, undefined],
			['NOT LIKE', true, undefined],
			['!~~', true, undefined],
		]) {
			const like = where(`SELECT id FROM dev.t WHERE ip ${op} 't0!%' ESCAPE '!'`);
			assert.strictEqual(like.kind, 'like', op);
			assert.strictEqual(like.negated, negated, op);
			assert.strictEqual(like.caseInsensitive, caseInsensitive, op);
			assert.strictEqual(like.escape, '!', op);
		}
	});

	it('matches case-insensitively with literal and column-valued patterns, and keeps NULL unknown', () => {
		const match = (pattern, value, escape) => compileExpr(ilikeExpr(pattern, escape)).eval({ v: value });
		assert.strictEqual(match('keep%', 'KEEP-1'), true);
		assert.strictEqual(match('%EP-_', 'keep-1'), true);
		assert.strictEqual(match('σοφ%', 'ΣΟΦΙΑ'), true);
		assert.strictEqual(match('s', 'ſ'), false);
		assert.strictEqual(match('k!%%', 'K%x', '!'), true);
		assert.strictEqual(match('keep%', null), null);
		assert.strictEqual(compileExpr(ilikeExpr('keep%', undefined, true)).eval({ v: 'KEEP' }), false);
		const dynamic = compileExpr({ ...ilikeExpr('', '!', true), pattern: { kind: 'column', name: 'p' } });
		assert.strictEqual(dynamic.eval({ v: 'KEEP-1', p: 'keep%' }), false);
		assert.strictEqual(dynamic.eval({ v: 'drop', p: 'keep%' }), true);
		assert.throws(() => dynamic.eval({ v: 'x', p: 'x!' }), EngineRuntimeError);
		assert.strictEqual(v2Like('keep%', 'KEEP-1'), false);
	});

	it("folds each code unit into exactly the units the matcher's RegExp i flag treats as equal", function () {
		this.timeout(60000);
		for (let code = 0; code <= 0xffff; code++) {
			const unit = String.fromCharCode(code);
			const members = caseFoldClass(unit);
			assert.ok(members.includes(unit), `U+${code.toString(16)}`);
			assert.strictEqual(new Set(members).size, members.length, `U+${code.toString(16)}`);
			for (const member of members) assert.ok(regExpEqual(unit, member), `U+${code.toString(16)} ~ ${member}`);
		}
		const probes = 'aAkKsSzZ09_%µμΜσςΣıİiIſ\u212aßẞǅǄǆΘθϑΩωΩ';
		for (const unit of probes) {
			const expected = [];
			for (let code = 0; code <= 0xffff; code++) {
				const other = String.fromCharCode(code);
				if (regExpEqual(unit, other)) expected.push(other);
			}
			assert.deepStrictEqual([...caseFoldClass(unit)].sort(), expected.sort(), unit);
		}
		assert.deepStrictEqual([...caseFoldClass('σ')].sort(), ['Σ', 'ς', 'σ'].sort());
		assert.ok(Object.isFrozen(caseFoldClass('µ')));
		assert.ok(Object.isFrozen(caseFoldClass('a')));
		assert.deepStrictEqual(caseFoldClass('ſ'), ['ſ']);
		assert.deepStrictEqual(caseFoldClass('\u212a'), ['\u212a']);
		assert.deepStrictEqual([...caseFoldClass('k')].sort(), ['K', 'k']);
	});

	describe('index conditions', () => {
		const convert = (expr) => whereToConditions(expr, ATTRS);
		const either = (comparator, values) =>
			values.length === 1 ? { comparator, value: values[0] } : { or: values.map((value) => ({ comparator, value })) };
		const shape = (cond) => {
			if (cond.conditions) return { [cond.operator]: cond.conditions.map(shape) };
			const out = { comparator: cond.comparator, value: cond.value };
			if (cond[ROW_MATCH]) out.checked = true;
			return out;
		};
		const checked = (comparator, values) => {
			const legs = values.map((value) => ({ comparator, value, checked: true }));
			return legs.length === 1 ? legs[0] : { or: legs };
		};
		const matcherOf = (cond) => (cond.conditions ? cond.conditions[0] : cond)[ROW_MATCH];
		const driver = {
			kind: 'binop',
			op: '=',
			left: { kind: 'column', name: 'v' },
			right: { kind: 'literal', value: 'x', sqlType: 'string' },
		};

		it('pushes the comparator LIKE uses, over every case spelling, with no residual', () => {
			for (const [pattern, comparator] of [
				['ab%', 'starts_with'],
				['ab', 'equals'],
			]) {
				const result = convert(ilikeExpr(pattern));
				assert.deepStrictEqual(result.conditions.map(shape), [either(comparator, ['ab', 'aB', 'Ab', 'AB'])], pattern);
				assert.strictEqual(result.residual, undefined, pattern);
			}
			assert.deepStrictEqual(convert(ilikeExpr('a1-b2-c%')).conditions.map(shape), [
				either('starts_with', ['a1-b2-c', 'a1-b2-C', 'a1-B2-c', 'a1-B2-C', 'A1-b2-c', 'A1-b2-C', 'A1-B2-c', 'A1-B2-C']),
			]);
			assert.deepStrictEqual(convert(ilikeExpr('12-%')).conditions.map(shape), [either('starts_with', ['12-'])]);
			assert.deepStrictEqual(convert(ilikeExpr('')).conditions.map(shape), [either('equals', [''])]);
			assert.deepStrictEqual(convert(ilikeExpr('%')).conditions.map(shape), [either('contains', [''])]);
			assert.deepStrictEqual(convert(ilikeExpr('%12%')).conditions.map(shape), [either('contains', ['12'])]);
			assert.deepStrictEqual(convert(ilikeExpr('k!%%', '!')).conditions.map(shape), [
				either('starts_with', ['k%', 'K%']),
			]);
			assert.strictEqual(convert(ilikeExpr('σ%')).conditions[0].conditions.length, 3);
			assert.strictEqual(convert(ilikeExpr('abcdef%')).conditions[0].conditions.length, 64);
		});

		it('pushes a suffix or substring with letters as one filter carrying the matcher, also inside a compound', () => {
			for (const [pattern, comparator] of [
				['%ab', 'ends_with'],
				['%ab%', 'contains'],
			]) {
				const result = convert(ilikeExpr(pattern));
				assert.deepStrictEqual(result.conditions.map(shape), [checked(comparator, ['ab'])], pattern);
				assert.strictEqual(result.residual, undefined, pattern);
				const matches = matcherOf(result.conditions[0]);
				assert.strictEqual(matches('xxAB'), true);
				assert.strictEqual(matches('xxAc'), false);
				const or = {
					kind: 'logical',
					op: 'or',
					args: [{ kind: 'logical', op: 'and', args: [driver, ilikeExpr(pattern)] }, driver],
				};
				assert.strictEqual(convert(or).residual, undefined, pattern);
			}
		});

		it('keeps negated and non-literal patterns residual, as LIKE', () => {
			for (const expr of [ilikeExpr('ab%', undefined, true), ilikeExpr('a_b%'), ilikeExpr('_b%'), ilikeExpr('a%b')]) {
				const result = convert(expr);
				assert.deepStrictEqual(result.conditions, []);
				assert.strictEqual(result.residual, expr);
			}
		});

		it('beyond 64 spellings, scans the spellings of a prefix, each checked by the matcher, anywhere', () => {
			for (const pattern of ['abcdefg%', 'abcdefg']) {
				const result = convert(ilikeExpr(pattern));
				assert.strictEqual(result.residual, undefined, pattern);
				const legs = result.conditions[0].conditions;
				assert.strictEqual(legs.length, 64);
				for (const leg of legs) {
					assert.strictEqual(leg.comparator, 'starts_with');
					assert.ok(regExpEqual('abcdef', leg.value), leg.value);
					assert.strictEqual(leg[ROW_MATCH], legs[0][ROW_MATCH]);
				}
				const matches = legs[0][ROW_MATCH];
				assert.strictEqual(matches('ABCDEFg'), true);
				assert.strictEqual(matches('ABCDEFx'), false);
				assert.strictEqual(matches('ABCDEFGx'), pattern.endsWith('%'));
			}
			const or = { kind: 'logical', op: 'or', args: [ilikeExpr('abcdefg%'), driver] };
			assert.strictEqual(convert(or).residual, undefined);
			assert.strictEqual(convert(or).conditions[0].conditions[0].conditions.length, 64);
		});

		it('cuts the spelled text before a unit whose key encoding changes with the key length', () => {
			for (const pattern of ['ab\ud83d%', 'ab\ud83dc%', 'ab\u0000c%', 'ab\u0004c', 'ab\ude00c%']) {
				const result = convert(ilikeExpr(pattern));
				assert.deepStrictEqual(
					result.conditions.map(shape),
					[checked('starts_with', ['ab', 'aB', 'Ab', 'AB'])],
					pattern
				);
				assert.strictEqual(result.residual, undefined, pattern);
			}
			assert.strictEqual(matcherOf(convert(ilikeExpr('ab\ud83d%')).conditions[0])('AB\ud83d\ude00'), true);
			assert.deepStrictEqual(convert(ilikeExpr('a\ud83d\ude00%')).conditions.map(shape), [
				either('starts_with', ['a\ud83d\ude00', 'A\ud83d\ude00']),
			]);
			assert.deepStrictEqual(convert(ilikeExpr('\ud83d\ude00%')).conditions.map(shape), [
				either('starts_with', ['\ud83d\ude00']),
			]);
			assert.deepStrictEqual(convert(ilikeExpr('a\u0005%')).conditions.map(shape), [
				either('starts_with', ['a\u0005', 'A\u0005']),
			]);
			assert.deepStrictEqual(convert(ilikeExpr('%\ud83d%')).conditions.map(shape), [either('contains', ['\ud83d'])]);
			for (const pattern of ['\ud83d%', '\u0000ab']) {
				const result = convert(ilikeExpr(pattern));
				assert.deepStrictEqual(result.conditions.map(shape), [checked('contains', [''])], pattern);
				assert.strictEqual(result.residual, undefined, pattern);
			}
		});

		it('spells only within the first 256 units an index key keeps, and bounds the spelled text', () => {
			assert.deepStrictEqual(convert(ilikeExpr('0'.repeat(256) + 'abcde%')).conditions.map(shape), [
				checked('starts_with', ['0'.repeat(256) + 'a']),
			]);
			assert.deepStrictEqual(convert(ilikeExpr('0'.repeat(255) + 'ab')).conditions.map(shape), [
				checked('starts_with', ['0'.repeat(255) + 'ab', '0'.repeat(255) + 'Ab']),
			]);
			const primaryKey = [{ name: 'v', type: 'String', indexed: true, isPrimaryKey: true }];
			assert.deepStrictEqual(
				whereToConditions(ilikeExpr('0'.repeat(256) + 'abcde%'), primaryKey).conditions.map(shape),
				[checked('starts_with', ['0'.repeat(256)])]
			);
			const result = convert(ilikeExpr('abcdef' + '0'.repeat(9_000) + 'g%'));
			assert.strictEqual(result.conditions[0].conditions.length, 64);
			assert.strictEqual(result.conditions[0].conditions[0].value.length, 257);
			assert.strictEqual(result.residual, undefined);
		});

		it('pushes nothing for a column that is not a declared, indexed String', () => {
			for (const attribute of [
				{ name: 'v', indexed: true, type: 'Any' },
				{ name: 'v', indexed: true, type: 'Int' },
				{ name: 'v', indexed: true },
				{ name: 'v', type: 'String' },
			]) {
				const expr = ilikeExpr('ab%');
				assert.strictEqual(whereToConditions(expr, [attribute]).residual, expr);
			}
		});
	});
});

describe('legacy LIKE', () => {
>>>>>>> d5a83bfbf (fix(sql): match ILIKE, NOT ILIKE, ~~* and !~~* case-insensitively on the v2 engine)
	const rows = ['t_0', 'tx0', 't!x0', 't!_0', 't0%', 't0!z', 't0a', 'T0%'].map((c) => ({ c }));
	const select = (where) => alasql(`SELECT c FROM ? WHERE ${where}`, [rows]).map((row) => row.c);

	it('keeps ESCAPE when a WHERE clause is serialized and re-parsed', () => {
		const sql = "SELECT id FROM t WHERE c LIKE 't0!%' ESCAPE '!' AND d NOT LIKE 'x#_' ESCAPE '#'";
		const text = alasql.parse(sql).statements[0].where.toString();
		assert.strictEqual(text, "c LIKE 't0!%' ESCAPE '!' AND d NOT LIKE 'x#_' ESCAPE '#'");
		assert.strictEqual(alasql.parse(`SELECT id FROM t WHERE ${text}`).statements[0].where.toString(), text);
	});

	it('keeps alasql semantics: case-insensitive, ESCAPE and classes; _ matches a line terminator, as in v2', () => {
		assert.deepStrictEqual(select("c LIKE 't0!%' ESCAPE '!'"), ['t0%', 'T0%']);
		assert.deepStrictEqual(select("c LIKE 't0%'"), ['t0%', 't0!z', 't0a', 'T0%']);
		assert.deepStrictEqual(select("c LIKE 't[!_]%'"), ['t_0', 't!x0', 't!_0']);
		assert.deepStrictEqual(select("c LIKE 't[^!_]%'"), ['tx0', 't0%', 't0!z', 't0a', 'T0%']);
		assert.deepStrictEqual(select("c LIKE '[s-u]0_'"), ['t0%', 't0a', 'T0%']);
		assert.strictEqual(alasql.utils.like('a_b', 'a\nb'), true);
		assert.strictEqual(alasql.utils.like('a%b', 'a\nb'), true);
		assert.strictEqual(alasql.utils.like('ABC', 'abc'), true);
		assert.strictEqual(alasql.utils.like('é', 'É'), true);
		assert.strictEqual(alasql.utils.like('s', 'ſ'), false);
		assert.strictEqual(alasql.utils.like('a%', null), false);
		assert.strictEqual(alasql.utils.like('12%', 12345), true);
		// A pattern that is not a string matches nothing, as in v2.
		assert.strictEqual(alasql.utils.like(123, '123'), false);
		assert.throws(() => alasql.utils.like(123, '123', '!!'), ClientError);
		assert.strictEqual(compileExpr(likeExpr(123)).eval({ v: '123' }), null);
	});

	it('treats characters alasql leaked into its regex as literals', () => {
		assert.strictEqual(alasql.utils.like('a$b', 'a$b'), true);
		assert.strictEqual(alasql.utils.like('^a', 'a'), false);
		assert.strictEqual(alasql.utils.like('a\\d', 'a\\d'), true);
		assert.strictEqual(alasql.utils.like('a!d', 'ad', '!'), true);
		assert.strictEqual(alasql.utils.like('a!d', 'a5', '!'), false);
		assert.strictEqual(alasql.utils.like('a[b', 'a[b'), true);
	});

	it('honors an escaped ] inside a class', () => {
		assert.strictEqual(alasql.utils.like('a[!]]', 'a]', '!'), true);
		assert.strictEqual(alasql.utils.like('a[!]]', 'a!]', '!'), false);
		assert.strictEqual(alasql.utils.like('[a!-c]', 'b', '!'), false);
		assert.strictEqual(alasql.utils.like('[a!-c]', '-', '!'), true);
		assert.strictEqual(alasql.utils.like('[^_]', 'a', '^'), true);
		assert.strictEqual(alasql.utils.like('[^_]', '_', '^'), false);
		assert.strictEqual(alasql.utils.like('[^^]]', 'a', '^'), true);
		assert.strictEqual(alasql.utils.like('[^^]]', ']', '^'), false);
		// An earlier `[` that never closes leaves a later class intact, whatever pairs the escape forms for it.
		assert.strictEqual(alasql.utils.like('[a[^]', '[ax', '^'), true);
		assert.strictEqual(alasql.utils.like('[a[^]', '[a[]', '^'), false);
		assert.strictEqual(alasql.utils.like('[a![b]', '[', '!'), true);
		assert.strictEqual(alasql.utils.like('[a![b]', '!', '!'), false);
	});

	it('folds case per code unit in every segment position', () => {
		assert.strictEqual(alasql.utils.like('%AbC%', 'xxabcxx'), true);
		assert.strictEqual(alasql.utils.like('%a.c%', 'xxA.Cxx'), true);
		assert.strictEqual(alasql.utils.like('%a.c%', 'xxabcxx'), false);
		assert.strictEqual(alasql.utils.like('%s%', 'x\u017fx'), false);
		assert.strictEqual(alasql.utils.like('%\u00e9%', 'x\u00c9x'), true);
		assert.strictEqual(alasql.utils.like('%[a-c]b%', 'xxBBxx'), true);
		assert.strictEqual(alasql.utils.like('%ab%ab', 'ab'), false);
	});

	it('agrees with the reference when classes split the noncharacters past 64 _', () => {
		// [pattern text, legacy only, accepts]
		const PIECES = [
			['%', true, null],
			['_', true, () => true],
			['a', true, (c) => c === 'a' || c === 'A'],
			['\uf8ff', true, (c) => c === '\uf8ff'],
			['\uf8fc', true, (c) => c === '\uf8fc'],
			['\ue000', true, (c) => c === '\ue000'],
			['[\uf800-\uf8fe]', true, (c) => c >= '\uf800' && c <= '\uf8fe'],
			['[^\uf8fd]', true, (c) => c !== '\uf8fd'],
			[`[^${SPLITTING_UNITS[0]}]`, true, (c) => !SPLITTING_UNITS[0].includes(c)],
		];
		const splitting = SPLITTING_UNITS.map((units) => [
			`[a${units}]`,
			true,
			(c) => c === 'a' || c === 'A' || units.includes(c),
		]);
		const ALPHABET = 'aaAb\n\uffff\ufffe\ufdd0\ufdef\uf8ff\uf8fe\uf8fd\uf8fc\uf8fb\uf800\ue000\ue001';
		const next = seededRandom(86);
		const sample = (accepts) => {
			for (;;) {
				const char = ALPHABET[next() % ALPHABET.length];
				if (accepts(char)) return char;
			}
		};
		const outcomes = new Set();
		for (let i = 0; i < 600; i++) {
			// Items keep a run of 65+ `_` beside another unit, so it counts toward the placeholder threshold.
			const items = [splitting, [...Array(65 + (next() % 10)).fill(PIECES[1]), PIECES[2]]];
			for (let n = next() % 6; n > 0; n--) {
				const piece = PIECES[next() % PIECES.length];
				items.splice(next() % (items.length + 1), 0, Array(1 + (next() % 3)).fill(piece));
			}
			const pieces = items.flat();
			if (next() % 3) pieces.unshift(PIECES[0]);
			if (next() % 3) pieces.push(PIECES[0]);
			const pattern = pieces.map(([text]) => text).join('');
			let value = pieces[0][2] ? '' : randomString(next, ALPHABET, 6);
			for (const [, , accepts] of pieces) value += accepts ? sample(accepts) : randomString(next, ALPHABET, 6);
			for (let n = i % 4 === 0 ? 0 : next() % 3; n > 0; n--) {
				const at = next() % value.length;
				value = value.slice(0, at) + ALPHABET[next() % ALPHABET.length] + value.slice(at + 1);
			}
			const expected = piecesLike(pieces, value);
			outcomes.add(expected);
			assert.strictEqual(
				alasql.utils.like(pattern, value),
				expected,
				`${JSON.stringify(value)} LIKE ${JSON.stringify(pattern)}`
			);
		}
		assert.deepStrictEqual(outcomes, new Set([true, false]));
	});

	it('matches values holding the placeholder pair in every segment position', () => {
		const run = '_'.repeat(65);
		// U+F8FF and U+F8FE, the first private-use pair, stand in for `_`; U+E000 and U+FFFF are ordinary units.
		for (const unit of ['\uf8ff', '\uf8fe', '\ue000', '\uffff', '\uf8ff\uf8fe']) {
			const ones = unit.repeat(65).slice(0, 65);
			const prefix = 'a'.repeat(6);
			for (const [pattern, value] of [
				[SPLITTING_CLASSES + 'a' + run + 'b', prefix + 'a' + ones + 'b'],
				[SPLITTING_CLASSES + '%a' + run + 'b', prefix + 'xa' + ones + 'b'],
				['a' + run + 'b%' + SPLITTING_CLASSES, 'a' + ones + 'bx' + prefix],
				['%' + SPLITTING_CLASSES + '%a' + run + 'b%', 'x' + prefix + 'xa' + ones + 'bx'],
			]) {
				assert.strictEqual(alasql.utils.like(pattern, value), true, JSON.stringify(pattern));
				assert.strictEqual(alasql.utils.like(pattern, value.replace(ones, ones.slice(1))), false);
				assert.strictEqual(alasql.utils.like(pattern.toUpperCase(), value), true);
			}
		}
	});

	it('refuses a pattern past 64 _ that names a unit of every placeholder pair', () => {
		const named = [];
		for (const [low, high] of [
			[0xfffe, 0xffff],
			[0xfdd0, 0xfdef],
			[0xe000, 0xf8ff],
		]) {
			for (let code = high - 1; code >= low; code -= 2) named.push(String.fromCharCode(code));
		}
		const run = '_'.repeat(65);
		const pattern = (units) => 'a' + run + '[' + units.join('') + ']';
		assert.throws(
			() => alasql.utils.like(pattern(named), 'a'),
			(error) => error instanceof ClientError && error.statusCode === 400 && /private-use/.test(error.message)
		);
		// One unit fewer leaves U+E001 and U+E000, so the pattern matches as usual.
		const fewer = named.filter((unit) => unit !== '\ue000');
		assert.strictEqual(alasql.utils.like(pattern(fewer), 'a' + 'x'.repeat(65) + '\ufffe'), true);
		assert.strictEqual(alasql.utils.like(pattern(fewer), 'a' + '\ue001'.repeat(65) + '\ufffe'), true);
		assert.strictEqual(alasql.utils.like(pattern(fewer), 'a' + '\ue000'.repeat(65) + '\ufffe'), true);
		assert.strictEqual(alasql.utils.like(pattern(fewer), 'a' + '\ue000'.repeat(65) + '\ue000'), false);
		// A range names only its endpoints.
		assert.strictEqual(alasql.utils.like('a' + run + '[\ue000-\uf8fe]', 'a' + '\uf8ff'.repeat(65) + '\ue005'), true);
		// At 64 `_`, `_` is any unit and nothing is refused.
		assert.strictEqual(
			alasql.utils.like('a' + '_'.repeat(64) + '[' + named.join('') + ']', 'a' + 'x'.repeat(64) + '\ufffe'),
			true
		);
	});

	it('rejects a malformed pattern or escape with a client error', () => {
		const clientError = (error) => error instanceof ClientError && error.statusCode === 400;
		assert.throws(() => alasql.utils.like('[z-a]', 'b'), clientError);
		assert.throws(() => alasql.utils.like('a!', 'a', '!'), clientError);
		assert.throws(() => alasql.utils.like('a!%', 'a%', '!!'), clientError);
		assert.throws(() => alasql.utils.like('a%', 'a', ''), clientError);
		assert.throws(() => alasql.utils.like('a%', 'a', 1), clientError);
		assert.strictEqual(alasql.utils.like('a%', 'a'), true);
	});

	it('matches correctly while evicting cached patterns by total length', () => {
		const body = ('x'.repeat(5_000) + '%').repeat(10);
		const patterns = Array.from({ length: 30 }, (_, i) => '%' + String(i).padStart(2, '0') + body);
		for (let round = 0; round < 2; round++) {
			for (const [i, pattern] of patterns.entries()) {
				assert.strictEqual(alasql.utils.like(pattern, String(i).padStart(2, '0') + 'X'.repeat(50_000)), true);
				assert.strictEqual(alasql.utils.like(pattern, 'nope'), false);
			}
		}
	});

	it('tokenizes unclosed [ in linear time', () => {
		assert.strictEqual(alasql.utils.like('['.repeat(10_000) + '%', '['.repeat(10_001)), true);
		// Linear: ~60 ms. Rescanning for `]` at every `[` (quadratic): ~50 s.
		const start = performance.now();
		assert.strictEqual(alasql.utils.like(('['.repeat(5_000) + '%').repeat(40), 'x'), false);
		assert.ok(performance.now() - start < 10_000);
	});
});

describe('LIKE cost is linear in the value (#1930)', function () {
	const fixture = join(__dirname, 'fixtures', 'likeTiming.js');
	// An empty root, so the child's logger reads neither the harness config nor an installed Harper's.
	let root;
	before(() => (root = mkdtempSync(join(tmpdir(), 'like-timing-'))));
	after(() => root && rmSync(root, { recursive: true, force: true }));
	const CASES = [
		['%_%_%_%_%_%_%_%_%_%_%_%_%_%_Z', 'a', 10_000],
		['%a%a%a%a%a%a%a%a%a%a%a%a%a%aZ', 'a', 10_000],
		['%' + 'a'.repeat(200) + '_b%', 'a', 10_000],
		['%' + '_'.repeat(9_999) + 'c%', 'a', 100_000],
		['%' + 'a'.repeat(9_998) + '_b%', 'a', 100_000],
		// When `_` stopped at line terminators, a search retrying every start cost value x width (SQA-133).
		['%' + '_'.repeat(10_000) + '%', 'a'.repeat(9_999) + '\n', 1_000_000, '', '', true],
		['%' + '_'.repeat(10_000) + '%', 'a'.repeat(9_998) + '\r\n', 1_000_000, '', '', true],
		['%' + '_'.repeat(10_000) + '%', 'a'.repeat(9_999) + '\u2028', 1_000_000, '', '', true],
		['%' + ('_'.repeat(99) + 'a').repeat(100) + '%', 'a'.repeat(9_999) + '\n', 1_000_000, '', '', true],
		['%' + '_'.repeat(5_000) + '!_' + '_'.repeat(4_999) + '%', 'a'.repeat(9_999) + '\n', 1_000_000, '!'],
		['%a%' + '_'.repeat(10_000) + '%', 'a'.repeat(9_999) + '\n', 1_000_000, '', '', true],
		['%_%', '\n', 1_000_000, '', '', true],
		['%\n' + '_'.repeat(9_998) + '\n%', 'a'.repeat(9_998) + '\n', 1_000_000, '', '', true],
		['%\n' + '_'.repeat(9_998) + '\n%', 'a'.repeat(9_999) + '\n', 1_000_000],
		['%' + '\n'.repeat(5_000) + '_'.repeat(5_000) + '%', '\n', 300_000, '', '', true],
		[
			'%' + '_'.repeat(5_000) + '[^a]' + '_'.repeat(4_999) + '%',
			'a'.repeat(4_998) + '\n',
			1_000_000,
			'',
			'legacy',
			true,
		],
		['%[^\n]' + '_'.repeat(9_999) + '%', 'a'.repeat(9_999) + '\n', 1_000_000, '', 'legacy', true],
		['%[b\n-]' + '_'.repeat(9_999) + '%', 'c', 1_000_000, '', 'legacy'],
		['%' + '_\na'.repeat(3_333) + '%', '\n\na', 1_000_000, '', '', true],
		['%' + 'b\n'.repeat(4_999) + 'b_%', 'b\n', 1_000_000, '', '', true],
		['%' + 'b[\n]'.repeat(4_999) + 'b_%', 'b\n', 1_000_000, '', 'legacy', true],
		// No unit matches a line terminator: only the stretches between them are searched.
		['%' + '[a-z]'.repeat(10_000) + '%', 'a'.repeat(4_999) + '\n', 1_000_000, '', 'legacy'],
		// Every segment fits where it starts, in a value holding the placeholder.
		[('%\n' + '_'.repeat(65)).repeat(1_000) + '%', '\n' + 'a'.repeat(64) + '\uffff', 1_000_000, '', '', true],
		[('%a' + '_'.repeat(65)).repeat(1_000) + '%', 'a', 10_000_000, '', '', true],
		// A row the anchors reject, or accept from a short prefix, costs no pass over a value full of placeholders.
		['a' + '_'.repeat(65) + 'b%', '\uffff', 10_000_000, '', 'legacy'],
		['%a' + '_'.repeat(65) + 'b', '\uffff', 10_000_000, '', 'legacy'],
		['_'.repeat(65) + 'a%', '\uffff'.repeat(65) + 'a', 10_000_000, '', '', true],
		['%a' + '_'.repeat(65) + 'b%', 'a' + '\uffff'.repeat(65) + 'b', 10_000_000, '', '', true],
		// Finding where the line ends must not cost the value for each segment.
		[('%' + 'a'.repeat(65)).repeat(1_000) + '%', 'a', 10_000_000, '', '', true],
	];

	const time = (engine, pattern, valueUnit, valueLength, escape) => {
		const child = spawnSync(process.execPath, [...process.execArgv, fixture], {
			input: JSON.stringify([engine, pattern, valueUnit, valueLength, escape || null]),
			encoding: 'utf8',
			timeout: 20_000,
			env: { ...process.env, ROOTPATH: root },
		});
		assert.strictEqual(child.signal, null, `matcher did not finish within 20 s (${engine})`);
		assert.strictEqual(child.status, 0, child.stderr);
		return JSON.parse(child.stdout);
	};

	it('compiles 16 wide segments past classes that split the noncharacters within the merge base time (SF-86)', () => {
		const tails = Array.from({ length: 16 }, (_, k) => String.fromCharCode(98 + k) + 'b');
		const pattern = '%' + SPLITTING_CLASSES + '%' + tails.map((tail) => '_'.repeat(9_998) + tail + '%').join('');
		const match = 'a'.repeat(6) + tails.map((tail) => 'x'.repeat(9_998) + tail).join('');
		const values = [match, match.slice(0, -2) + 'zz', ...Array(18).fill('x'.repeat(100_000))];
		const reference = (value) => {
			let from = value.indexOf('a'.repeat(6));
			if (from < 0) return false;
			from += 6;
			for (const tail of tails) {
				while (from + 10_000 <= value.length && value.slice(from + 9_998, from + 10_000) !== tail) from++;
				if (from + 10_000 > value.length) return false;
				from += 10_000;
			}
			return true;
		};
		const { result, ms } = time(
			'legacy',
			pattern,
			values.map((value) => [value, value.length])
		);
		assert.deepStrictEqual(result, values.map(reference));
		assert.deepStrictEqual(result.slice(0, 2), [true, false]);
		// The head before the fix took ~5 s, compiling each `_` as `[^]`; the merge base ~180 ms.
		assert.ok(ms < 1_000, `legacy took ${ms.toFixed(0)} ms`);
	});

	it('matches a 10,000-wide middle segment over 20 values of 100,000 characters with line feeds, under 2 s', () => {
		const units = Array.from({ length: 20 }, (_, i) => [
			'a'.repeat([4_999, 9_998, 9_999, 3_332][i % 4]) + '\n',
			100_000,
		]);
		const values = units.map(([unit, length]) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length));
		// [pattern, [offset, character] pairs the rest of the segment leaves to `_`]
		const CASES = [
			['%' + '_'.repeat(10_000) + '%', []],
			[
				'%\n' + '_'.repeat(9_998) + '\n%',
				[
					[0, '\n'],
					[9_999, '\n'],
				],
			],
		];
		const matchesAt = (value, start, literals) => literals.every(([offset, char]) => value[start + offset] === char);
		const reference = (value, literals) => {
			for (let start = 0; start + 10_000 <= value.length; start++) if (matchesAt(value, start, literals)) return true;
			return false;
		};
		for (const [i, [pattern, literals]] of CASES.entries()) {
			const expected = values.map((value) => reference(value, literals));
			if (i === 1) assert.deepStrictEqual(new Set(expected), new Set([true, false]));
			for (const engine of ['v2', 'legacy']) {
				const { result, ms } = time(engine, pattern, units);
				assert.deepStrictEqual(result, expected, engine);
				assert.ok(ms < 2_000, `${engine} took ${ms.toFixed(0)} ms`);
			}
		}
	});

	for (const engine of ['v2', 'legacy']) {
		for (const [pattern, valueUnit, valueLength, escape, only, expected = false] of CASES) {
			if (only && only !== engine) continue;
			const shown = JSON.stringify(pattern.length > 40 ? pattern.slice(0, 40) + '…' : pattern);
			const unitShown = JSON.stringify(valueUnit.length > 2 ? '…' + valueUnit.slice(-2) : valueUnit).replace(
				'\u2028',
				'\\u2028'
			);
			it(`${engine}: ${shown} against ${valueLength.toLocaleString('en-US')} characters of ${unitShown}`, () => {
				const { result, ms } = time(engine, pattern, valueUnit, valueLength, escape);
				assert.strictEqual(result, expected);
				assert.ok(ms < 200, `${engine} took ${ms.toFixed(1)} ms`);
			});
		}
	}
});
