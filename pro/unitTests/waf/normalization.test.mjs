import assert from 'node:assert';
import {
	canonicalizePath,
	compileRules,
	decodePercent,
	deferralReasons,
	parseCidr,
	parseQueryString,
	parseQueryViews,
} from '#src/pro/waf/matcher';
import { logValue } from '#src/pro/waf/waf';
import { makeWafRuleOperations } from '#src/pro/waf/ruleOperations';

const BASE = { enabled: true, priority: 1, phase: 'request', action: 'block', blockStatus: 403 };
const SUPER_USER = { username: 'admin', role: { permission: { super_user: true } } };

function makeRequest({ ip, method = 'GET', path = '/', query } = {}) {
	return { ip, method, path: canonicalizePath(path), query, getHeader: () => undefined };
}

function matchedIds(matcher, request) {
	return matcher.evaluate(makeRequest(request))?.ruleIds ?? [];
}

describe('WAF decodePercent', () => {
	it('decodes up to two passes on every surface', () => {
		assert.strictEqual(decodePercent('%2527'), "'");
		assert.strictEqual(decodePercent('%252527'), '%27');
		assert.strictEqual(canonicalizePath('/a%2527'), "/a'");
		assert.strictEqual(parseQueryViews('q=%2527').once.get('q'), '%27');
		assert.strictEqual(parseQueryViews('q=%2527').twice.get('q'), "'");
		assert.strictEqual(parseQueryViews('q=plain&flag').twice, null);
	});

	it('decodes the valid escapes around a malformed one', () => {
		assert.strictEqual(decodePercent('%27%ZZ'), "'%ZZ");
		assert.strictEqual(decodePercent('%27 OR 1=1%'), "' OR 1=1%");
		assert.strictEqual(decodePercent('10%25'), '10%');
		assert.strictEqual(parseQueryString('q=%27%ZZ').get('q'), "'%ZZ");
	});

	it('reads escaped bytes as UTF-8, replacing invalid sequences', () => {
		assert.strictEqual(decodePercent('%E2%82%AC'), '€');
		assert.strictEqual(decodePercent('%C0x'), '\uFFFDx');
		assert.strictEqual(decodePercent('é%20'), 'é ');
	});

	it("maps '+' to a space only in the raw query text", () => {
		const { once, twice } = parseQueryViews('a+b=%2B&c=%252B');
		assert.strictEqual(once.get('a b'), '+');
		assert.strictEqual(once.get('c'), '%2B');
		assert.strictEqual(twice.get('c'), '+');
		assert.strictEqual(parseQueryString('c=%252B').get('c'), '%2B');
	});
});

describe('WAF path and query decode to the same depth', () => {
	const matcher = compileRules([
		{ ...BASE, id: 'path-quote', match: { path: { prefix: "/q'" } } },
		{ ...BASE, id: 'query-quote', match: { query: [{ name: 'q', op: 'contains', value: "'" }] } },
		{ ...BASE, id: 'percent-literal', match: { query: [{ name: 'p', op: 'equals', value: '%41' }] } },
		{ ...BASE, id: 'percent-regex', match: { query: [{ name: 'r', op: 'regex', value: '^%41$' }] } },
	]);

	it('blocks a double-encoded payload in the path and in the query alike', () => {
		assert.deepStrictEqual(matchedIds(matcher, { path: '/q%2527' }), ['path-quote']);
		assert.deepStrictEqual(matchedIds(matcher, { path: '/search', query: 'q=%2527' }), ['query-quote']);
	});

	it('matches a query residual after decoding', () => {
		const residual = compileRules([
			{
				...BASE,
				id: 'ip-then-query',
				match: { ip: '198.51.100.7', query: [{ name: 'q', op: 'contains', value: "'" }] },
			},
		]);
		assert.deepStrictEqual(matchedIds(residual, { ip: '198.51.100.7', query: 'q=%2527' }), ['ip-then-query']);
		assert.deepStrictEqual(matchedIds(residual, { ip: '198.51.100.7', query: 'q=%2520' }), []);
	});

	it('cannot be evaded by a malformed escape elsewhere in the value', () => {
		assert.deepStrictEqual(matchedIds(matcher, { path: '/s', query: 'q=%27%ZZ' }), ['query-quote']);
	});

	it('breaks equal-priority IPv4 ties in interval-walk order', () => {
		const statusFor = (rules) =>
			compileRules(rules).evaluate({ ip: '10.1.2.3', method: 'GET', path: '/', getHeader: () => undefined }).status;
		const block = (id, blockStatus, ip) => ({ ...BASE, id, blockStatus, match: { ip } });
		assert.strictEqual(statusFor([block('all', 451, '0.0.0.0/0'), block('ten', 452, '10.0.0.0/8')]), 452);
		assert.strictEqual(statusFor([block('low', 453, '0.0.0.0/4'), block('all', 451, '0.0.0.0/0')]), 451);
		assert.strictEqual(statusFor([block('all-a', 451, '0.0.0.0/0'), block('all-b', 454, '0.0.0.0/0')]), 454);
		assert.strictEqual(statusFor([block('all', 451, '0.0.0.0/0'), block('low-v6', 452, ['0.0.0.0/4', '::/0'])]), 451);
		assert.strictEqual(statusFor([block('both', 451, ['0.0.0.0/0', '::/0'])]), 451);
	});

	it('decodes a path dense with escapes', () => {
		assert.strictEqual(canonicalizePath('/' + '%41'.repeat(5000)), '/' + 'A'.repeat(5000));
		assert.strictEqual(decodePercent('%41'.repeat(3) + '%ZZ'), 'AAA%ZZ');
		assert.strictEqual(decodePercent('50%-off'), '50%-off');
		assert.strictEqual(decodePercent('%2541%ZZ'), 'A%ZZ');
		assert.strictEqual(decodePercent('%ZZ%2541'), '%ZZA');
		assert.strictEqual(decodePercent('%c0%af'), '\ufffd\ufffd');
	});

	it('decodes ASCII-only and multi-byte escapes alike', () => {
		assert.strictEqual(decodePercent('/a%20b%2F%e2%82%ac%25'), '/a b/\u20ac%');
		assert.strictEqual(decodePercent('%e2%82'), '\ufffd');
		assert.strictEqual(decodePercent('/caf\u00e9%20x'), '/caf\u00e9 x');
	});

	it('compiles an exists condition whatever its unused value is', () => {
		const exists = compileRules([
			{ ...BASE, id: 'has-debug', match: { query: [{ name: 'debug', op: 'exists', value: true }] } },
			{ ...BASE, id: 'other', match: { path: { exact: '/other' } } },
		]);
		assert.strictEqual(exists.ruleCount, 2);
		assert.deepStrictEqual(matchedIds(exists, { path: '/s', query: 'debug' }), ['has-debug']);
	});

	it('keeps every match an existing query rule had on the once-decoded value', () => {
		assert.deepStrictEqual(matchedIds(matcher, { path: '/s', query: 'p=%2541' }), ['percent-literal']);
		assert.deepStrictEqual(matchedIds(matcher, { path: '/s', query: 'r=%2541' }), ['percent-regex']);
		assert.deepStrictEqual(matchedIds(matcher, { path: '/s', query: 'p=A&r=%41' }), []);
	});

	it('reparses the query when a reused request object carries a new one', () => {
		const request = { ip: '192.0.2.1', method: 'GET', path: '/s', query: 'q=%2527', getHeader: () => undefined };
		assert.deepStrictEqual(matcher.evaluate(request).ruleIds, ['query-quote']);
		request.query = 'q=plain';
		assert.strictEqual(matcher.evaluate(request), null);
	});

	it('never pairs a name from one decode level with a value from the other', () => {
		const pairs = compileRules([
			{ ...BASE, id: 'q-encoded', match: { query: [{ name: 'q', op: 'equals', value: '%41' }] } },
		]);
		assert.deepStrictEqual(matchedIds(pairs, { path: '/s', query: '%2571=%2541' }), []);
		assert.deepStrictEqual(matchedIds(pairs, { path: '/s', query: 'q=%2541' }), ['q-encoded']);
	});

	it('requires every query condition of a rule to hold in the same decode view', () => {
		const both = compileRules([
			{
				...BASE,
				id: 'both',
				action: 'log',
				match: {
					query: [
						{ name: 'q', op: 'equals', value: '%41' },
						{ name: 'q', op: 'equals', value: 'A' },
					],
				},
			},
			{
				...BASE,
				id: 'ip-both',
				action: 'log',
				match: {
					ip: '198.51.100.7',
					query: [
						{ name: 'q', op: 'equals', value: '%41' },
						{ name: 'q', op: 'equals', value: 'A' },
					],
				},
			},
		]);
		assert.deepStrictEqual(matchedIds(both, { ip: '198.51.100.7', path: '/s', query: 'q=%2541' }), []);
		assert.deepStrictEqual(matchedIds(both, { ip: '198.51.100.7', path: '/s', query: 'q=%41&q=%2541' }).sort(), [
			'both',
			'ip-both',
		]);
	});

	it('matches a twice-encoded parameter name', () => {
		assert.deepStrictEqual(matchedIds(matcher, { path: '/s', query: '%2571=%27' }), ['query-quote']);
	});
});

describe('WAF IPv4-mapped IPv6 addresses', () => {
	it('compiles a mapped anchor to an IPv4 interval', () => {
		assert.deepStrictEqual(parseCidr('::ffff:203.0.113.9'), { kind: 'v4', start: 0xcb007109, end: 0xcb007109 });
		assert.deepStrictEqual(parseCidr('::FFFF:CB00:7109'), { kind: 'v4', start: 0xcb007109, end: 0xcb007109 });
		assert.deepStrictEqual(parseCidr('::ffff:203.0.113.0/120'), { kind: 'v4', start: 0xcb007100, end: 0xcb0071ff });
		assert.deepStrictEqual(parseCidr('::ffff:0:0/96'), { kind: 'v4', start: 0, end: 0xffffffff });
		assert.strictEqual(parseCidr('::ffff:0:0/80').kind, 'v6');
		assert.strictEqual(parseCidr('::ffff:0:0/129'), null);
	});

	const matcher = compileRules([
		{ ...BASE, id: 'mapped-host', match: { ip: '::ffff:203.0.113.9' } },
		{ ...BASE, id: 'mapped-net', match: { ip: '::ffff:198.51.100.0/120' } },
		{ ...BASE, id: 'v6-host', match: { ip: '2001:db8::1' } },
	]);

	it('blocks the IPv4 client in every spelling of its address', () => {
		for (const ip of [
			'203.0.113.9',
			'::ffff:203.0.113.9',
			'::FFFF:203.0.113.9',
			'::ffff:cb00:7109',
			'0:0:0:0:0:ffff:cb00:7109',
		])
			assert.deepStrictEqual(matchedIds(matcher, { ip }), ['mapped-host'], ip);
		assert.deepStrictEqual(matchedIds(matcher, { ip: '203.0.113.10' }), []);
		assert.deepStrictEqual(matchedIds(matcher, { ip: '198.51.100.250' }), ['mapped-net']);
		assert.deepStrictEqual(matchedIds(matcher, { ip: '198.51.101.0' }), []);
	});

	it('folds a zoned mapped host and reports a zoned mapped prefix invalid', () => {
		const zoned = compileRules([
			{ ...BASE, id: 'zoned', match: { ip: '::ffff:c000:201%/96' } },
			{ ...BASE, id: 'zoned-120', match: { ip: '::ffff:203.0.113.0%eth0/120' } },
		]);
		assert.ok(zoned.invalidRules.has('zoned'));
		assert.ok(zoned.invalidRules.has('zoned-120'));
		assert.deepStrictEqual(matchedIds(zoned, { ip: '203.0.113.9' }), []);
		const zonedHost = compileRules([{ ...BASE, id: 'zoned-host', match: { ip: '::ffff:c000:201%eth0' } }]);
		assert.deepStrictEqual(matchedIds(zonedHost, { ip: '192.0.2.1' }), ['zoned-host']);
	});

	it('keeps an IPv6 prefix shorter than /96 an IPv6-only rule', () => {
		const wide = compileRules([
			{ ...BASE, id: 'mapped-80', match: { ip: '::ffff:0:0/80' } },
			{ ...BASE, id: 'all-v6', match: { ip: '::/0' } },
		]);
		for (const ip of ['203.0.113.9', '::ffff:203.0.113.9', '::FFFF:CB00:7109'])
			assert.deepStrictEqual(matchedIds(wide, { ip }), [], ip);
		assert.deepStrictEqual(matchedIds(wide, { ip: '2001:db8::5' }), ['all-v6']);
	});

	it('still matches native IPv6 rules', () => {
		assert.deepStrictEqual(matchedIds(matcher, { ip: '2001:db8::1' }), ['v6-host']);
		assert.deepStrictEqual(matchedIds(matcher, { ip: '2001:db8:ffff::1' }), []);
	});

	it('folds a noncanonical mapped request into the IPv4 index when only IPv4 rules exist', () => {
		const v4Only = compileRules([{ ...BASE, id: 'v4', match: { ip: '203.0.113.0/24' } }]);
		assert.deepStrictEqual(matchedIds(v4Only, { ip: '::FFFF:CB00:7109' }), ['v4']);
		assert.deepStrictEqual(matchedIds(v4Only, { ip: '2001:db8:ffff::7' }), []);
		assert.deepStrictEqual(matchedIds(v4Only, { ip: 'ffff:not-an-address' }), []);
	});
});

describe('WAF logValue', () => {
	it('leaves an ordinary value as it is', () => {
		assert.strictEqual(logValue('/api/products/42'), '/api/products/42');
		assert.strictEqual(logValue('::ffff:127.0.0.1'), '::ffff:127.0.0.1');
		assert.strictEqual(logValue(undefined), 'undefined');
	});

	it('quotes and escapes a value that could end or forge a log line', () => {
		const forged = '/x\r\n[notify] WAF blocked GET /admin';
		const rendered = logValue(forged);
		assert.strictEqual(rendered, JSON.stringify(forged));
		assert.ok(!/[\r\n]/.test(rendered));
		assert.strictEqual(JSON.parse(rendered), forged);
	});

	it('quotes a value with whitespace, so a path cannot pose as the fields after it', () => {
		const posing = '/login from 8.8.8.8 (rules: allowlist)';
		assert.strictEqual(logValue(posing), JSON.stringify(posing));
		assert.strictEqual(logValue('/a\tb'), '"/a\\tb"');
	});

	it('escapes the characters JSON.stringify leaves raw', () => {
		const value = 'a\x7fb\x85c\u2028d\u2029e';
		const rendered = logValue(value);
		assert.strictEqual(rendered, '"a\\u007fb\\u0085c\\u2028d\\u2029e"');
		assert.strictEqual(JSON.parse(rendered), value);
	});

	it('quotes any value holding a quote or backslash, so no plain value looks quoted', () => {
		assert.strictEqual(logValue('"/x"'), '"\\"/x\\""');
		assert.strictEqual(logValue('/a\\b'), '"/a\\\\b"');
	});
});

describe('WAF rules the engine compiles out', () => {
	const RULE = { ...BASE, id: 'r1', match: { path: { prefix: '/blocked/' } } };

	function makeFakeTable() {
		const map = new Map();
		return {
			map,
			get: (id) => map.get(id),
			put: (id, record) => map.set(id, record),
			delete: (id) => map.delete(id),
			primaryStore: { getRange: () => Array.from(map, ([key, value]) => ({ key, value })) },
		};
	}

	async function rejection(promise) {
		try {
			await promise;
		} catch (error) {
			return error;
		}
		assert.fail('expected the operation to be refused');
	}

	it('reports a stored row it cannot read as invalid and compiles the rest', () => {
		const matcher = compileRules([
			{ ...RULE, id: 'unreadable', action: 10n },
			{ ...RULE, id: 'fine' },
		]);
		assert.strictEqual(matcher.ruleCount, 1);
		assert.ok(matcher.invalidRules.has('unreadable'));
	});

	it('reports a stored row with an unknown phase as invalid', () => {
		const matcher = compileRules([
			{ ...RULE, id: 'bogus', phase: 'bogus' },
			{ ...RULE, id: 'fine' },
		]);
		assert.strictEqual(matcher.ruleCount, 1);
		assert.ok(matcher.invalidRules.has('bogus'));
	});

	it('defers a requestBody-phase rule and reports it', () => {
		const rule = { ...RULE, phase: 'requestBody' };
		assert.deepStrictEqual(deferralReasons(rule), ["phase 'requestBody' is not enforced in this version"]);
		const matcher = compileRules([rule]);
		assert.strictEqual(matcher.ruleCount, 0);
		assert.ok(matcher.unsupportedRules.has('r1'));
	});

	it('add_waf_rule refuses a reserved feature, naming it, and stores nothing', async () => {
		const table = makeFakeTable();
		const operations = makeWafRuleOperations(table);
		for (const rule of [
			{ ...RULE, action: 'challenge' },
			{ ...RULE, phase: 'requestBody' },
			{ ...RULE, rateLimit: { key: ['ip'], limit: 5 } },
			{ ...RULE, match: { ...RULE.match, ja4: 't13d' } },
		]) {
			const error = await rejection(operations.addWafRule({ hdb_user: SUPER_USER, rule }));
			assert.strictEqual(error.statusCode, 400);
			assert.match(error.message, /would not be enforced: .*not enforced in this version/);
		}
		const challenge = await rejection(
			operations.addWafRule({ hdb_user: SUPER_USER, rule: { ...RULE, action: 'challenge' } })
		);
		assert.match(challenge.message, /action 'challenge'/);
		assert.strictEqual(table.map.size, 0);
		assert.deepStrictEqual(await operations.listWafRules({ hdb_user: SUPER_USER }), []);
	});

	it('alter_waf_rule refuses a patch that would compile an enforced rule out, keeping the stored rule', async () => {
		const table = makeFakeTable();
		const operations = makeWafRuleOperations(table);
		await operations.addWafRule({ hdb_user: SUPER_USER, rule: RULE });
		const before = table.map.get('r1');
		const error = await rejection(
			operations.alterWafRule({ hdb_user: SUPER_USER, id: 'r1', rateLimit: { key: ['ip'], limit: 5 } })
		);
		assert.strictEqual(error.statusCode, 400);
		assert.match(error.message, /rateLimit is not enforced/);
		assert.strictEqual(table.map.get('r1'), before);
	});

	it('list_waf_rules marks a stored deferred rule, which alter can disable or make enforceable', async () => {
		const table = makeFakeTable();
		const operations = makeWafRuleOperations(table);
		const legacy = { ...RULE, rateLimit: { key: ['ip'], limit: 5 } };
		table.map.set('r1', legacy);
		table.map.set('r2', { ...RULE, id: 'r2' });
		const listed = await operations.listWafRules({ hdb_user: SUPER_USER });
		assert.deepStrictEqual(listed.find((rule) => rule.id === 'r1').deferred, [
			'rateLimit is not enforced in this version',
		]);
		assert.strictEqual(listed.find((rule) => rule.id === 'r2').deferred, undefined);
		assert.strictEqual(legacy.deferred, undefined);

		table.map.set('r3', { ...RULE, id: 'r3', deferred: ['written by hand'], note: 'kept' });
		const r3 = (await operations.listWafRules({ hdb_user: SUPER_USER })).find((rule) => rule.id === 'r3');
		assert.strictEqual(r3.deferred, undefined);
		assert.strictEqual(r3.note, 'kept');

		await operations.alterWafRule({ hdb_user: SUPER_USER, id: 'r1', enabled: false });
		assert.strictEqual(table.map.get('r1').enabled, false);
		const edited = await rejection(operations.alterWafRule({ hdb_user: SUPER_USER, id: 'r1', description: 'tuned' }));
		const disabledEdit = await rejection(
			operations.alterWafRule({ hdb_user: SUPER_USER, id: 'r1', enabled: false, description: 'tuned' })
		);
		assert.strictEqual(disabledEdit.statusCode, 400);
		assert.strictEqual(edited.statusCode, 400);
		assert.ok(/rateLimit/.test(edited.message), edited.message);
		const added = await rejection(
			operations.alterWafRule({ hdb_user: SUPER_USER, id: 'r1', enabled: false, action: 'challenge' })
		);
		assert.strictEqual(added.statusCode, 400);
		assert.ok(/action 'challenge'/.test(added.message), added.message);

		await operations.alterWafRule({ hdb_user: SUPER_USER, id: 'r1', rateLimit: null });
		const relisted = await operations.listWafRules({ hdb_user: SUPER_USER });
		assert.strictEqual(relisted.find((rule) => rule.id === 'r1').deferred, undefined);
	});

	it('still answers 409 for a supported duplicate', async () => {
		const table = makeFakeTable();
		const operations = makeWafRuleOperations(table);
		await operations.addWafRule({ hdb_user: SUPER_USER, rule: RULE });
		const error = await rejection(operations.addWafRule({ hdb_user: SUPER_USER, rule: RULE }));
		assert.strictEqual(error.statusCode, 409);
	});
});
