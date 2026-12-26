'use strict';
const assert = require('assert');

const {
	Headers,
	SessionHeaders,
	appendHeader,
	mergeHeaders,
	toWriteHeadHeaders,
	withSessionHeaders,
	addVaryHeader,
} = require('#src/server/serverHelpers/Headers');
describe('Test Headers', () => {
	describe(`Create and modify headers`, function () {
		it('should handle headers', async function () {
			const headers = new Headers();
			assert.equal(Array.from(headers).length, 0);
			assert.equal(headers.get('NaMe'), undefined);
			assert.equal(headers.has('NaMe'), false);
			headers.set('nAmE', 'value');
			assert.equal(headers.get('NaMe'), 'value');
			assert.equal(headers.has('NaMe'), true);
			headers.setIfNone('name', 'value changed');
			assert.equal(headers.get('NaMe'), 'value');
			assert.equal(headers.has('NAME'), true);
			headers.append('naMe', 'value2');
			assert.deepEqual(headers.get('NaMe'), ['value', 'value2']);
			assert.equal(Array.from(headers).length, 1);

			// Test set() with non-string, non-array value
			headers.set('X-Number', 123);
			assert.equal(headers.get('X-Number'), '123');
			assert.equal(typeof headers.get('X-Number'), 'string');

			// Test append() to existing array - exercises the early return path
			headers.set('X-Array', ['value1', 'value2']);
			headers.append('X-Array', 'value3');
			const arrayValue = headers.get('X-Array');
			assert.ok(Array.isArray(arrayValue));
			assert.equal(arrayValue.length, 3);
			assert.equal(arrayValue[2], 'value3');

			// Test setIfNone with non-string value
			headers.setIfNone('X-NewNumber', 456);
			assert.equal(headers.get('X-NewNumber'), '456');

			// Test append with non-string value
			headers.append('X-Numbers', 789);
			assert.equal(headers.get('X-Numbers'), '789');

			// Test methods with non-string name parameter
			headers.set(123, 'value-for-number-name');
			assert.equal(headers.get(123), 'value-for-number-name');
			assert.equal(headers.get('123'), 'value-for-number-name');
			assert.ok(headers.has(123));

			headers.setIfNone(456, 'another-value');
			assert.equal(headers.get(456), 'another-value');

			headers.append(789, 'appended-value');
			assert.equal(headers.get(789), 'appended-value');
		});
		it('should delete case-insensitively', function () {
			const headers = new Headers();
			headers.set('Content-Length', '10');
			assert.equal(headers.delete('content-LENGTH'), true);
			assert.equal(headers.has('Content-Length'), false);
			assert.equal(headers.delete('content-length'), false);
			headers.set(123, 'value');
			assert.equal(headers.delete(123), true);
			assert.equal(headers.has('123'), false);
		});

		it('should handle append with commas', async function () {
			const headers = new Headers();
			headers.append('name-with-commas', 'value', true);
			headers.append('name-with-commas', 'value2', true);
			appendHeader(headers, 'name-with-commas', 'value3', true);
			assert.equal(headers.get('name-with-commas'), 'value, value2, value3');

			// Test comma-delimited append when existing value is already an array
			headers.set('Accept', ['text/html', 'application/json']);
			headers.append('Accept', 'text/plain', true);
			assert.equal(headers.get('Accept'), 'text/html, application/json, text/plain');
		});
		it('should handle append with commas on a Map', async function () {
			const headers = new Map();
			appendHeader(headers, 'name-with-commas', 'value', true);
			appendHeader(headers, 'name-with-commas', 'value2', true);
			appendHeader(headers, 'name-with-commas', 'value3', true);
			assert.equal(headers.get('name-with-commas'), 'value, value2, value3');
		});
		it('construct headers from object', async function () {
			const headers = new Headers({ name: 'value', name2: 'value2' });
			assert.equal(headers.get('name'), 'value');
			assert.equal(headers.get('name2'), 'value2');
		});
		it('construct headers from Map and merge', async function () {
			let map = new Map();
			map.set('name', 'value');
			map.set('name2', 'value2');
			let headers = new Headers(map);
			assert.equal(headers.get('name'), 'value');
			assert.equal(headers.get('name2'), 'value2');
			headers = mergeHeaders(headers, new Headers({ name2: 'value3', name3: 'value4' }));
			assert.equal(headers.get('name'), 'value');
			assert.equal(headers.get('name2'), 'value2');
			assert.equal(headers.get('name3'), 'value4');
		});
		it('should handle multiple Set-Cookie headers correctly', async function () {
			const headers = new Headers();
			headers.append('Set-Cookie', 'session=abc123');
			headers.append('Set-Cookie', 'user=john');

			// Verify internal storage
			assert.deepEqual(headers.get('Set-Cookie'), ['session=abc123', 'user=john']);

			// Verify serialization - should return ONE entry with an array value
			// Node.js setHeader() will handle the array and create multiple Set-Cookie headers
			const serialized = Array.from(headers);
			assert.equal(serialized.length, 1, 'Should have 1 header entry with array value');
			assert.deepEqual(serialized[0], ['Set-Cookie', ['session=abc123', 'user=john']]);
		});
		it('should keep non-Set-Cookie headers with arrays merged (not split)', async function () {
			const headers = new Headers();
			// Other headers with multiple values should stay as arrays (to be comma-separated)
			headers.append('Accept', 'text/html');
			headers.append('Accept', 'application/json');
			headers.append('Set-Cookie', 'session=abc');
			headers.append('Set-Cookie', 'user=john');

			const serialized = Array.from(headers);

			// Accept should be a single entry with an array value
			const acceptHeaders = serialized.filter(([name]) => name === 'Accept');
			assert.equal(acceptHeaders.length, 1, 'Accept should be a single entry');
			assert.deepEqual(acceptHeaders[0], ['Accept', ['text/html', 'application/json']]);

			// Set-Cookie should also be a single entry with an array value
			const setCookies = serialized.filter(([name]) => name === 'Set-Cookie');
			assert.equal(setCookies.length, 1, 'Set-Cookie should be 1 entry with array value');
			assert.deepEqual(setCookies[0], ['Set-Cookie', ['session=abc', 'user=john']]);
		});
		it('should handle set() with array values and ensure array elements are strings', async function () {
			const headers = new Headers();
			// Set with an array value directly
			headers.set('Set-Cookie', ['cookie1=value1', 'cookie2=value2']);

			// Verify the value is stored as an array with string elements
			const value = headers.get('Set-Cookie');
			assert.ok(Array.isArray(value), 'Value should be an array');
			assert.equal(value.length, 2, 'Array should have 2 elements');
			assert.equal(typeof value[0], 'string', 'First element should be a string');
			assert.equal(typeof value[1], 'string', 'Second element should be a string');
			assert.equal(value[0], 'cookie1=value1');
			assert.equal(value[1], 'cookie2=value2');

			// Test with non-string array elements (like numbers)
			headers.set('X-Custom', [123, 456]);
			const customValue = headers.get('X-Custom');
			assert.ok(Array.isArray(customValue), 'Value should be an array');
			assert.equal(typeof customValue[0], 'string', 'First element should be converted to string');
			assert.equal(typeof customValue[1], 'string', 'Second element should be converted to string');
			assert.equal(customValue[0], '123');
			assert.equal(customValue[1], '456');
		});
		it('should handle appendHeader with headers.set path (no append method)', async function () {
			// Create a plain object with get/set methods but no append
			const headers = {
				values: {},
				get(name) {
					return this.values[name.toLowerCase()];
				},
				set(name, value) {
					this.values[name.toLowerCase()] = value;
				},
			};

			// Test comma-delimited append via headers.set
			appendHeader(headers, 'Accept', 'text/html', true);
			appendHeader(headers, 'Accept', 'application/json', true);
			assert.equal(headers.get('Accept'), 'text/html, application/json');

			// Test non-comma-delimited append with arrays
			appendHeader(headers, 'Set-Cookie', 'cookie1=value1', false);
			appendHeader(headers, 'Set-Cookie', 'cookie2=value2', false);
			const cookies = headers.get('Set-Cookie');
			assert.ok(Array.isArray(cookies), 'Should be an array');
			assert.equal(cookies.length, 2);
			assert.equal(cookies[0], 'cookie1=value1');
			assert.equal(cookies[1], 'cookie2=value2');

			// Test appending to existing array
			appendHeader(headers, 'Set-Cookie', 'cookie3=value3', false);
			const cookies2 = headers.get('Set-Cookie');
			assert.equal(cookies2.length, 3);
			assert.equal(cookies2[2], 'cookie3=value3');

			// Test comma-delimited append when existing is an array
			headers.set('Accept', ['text/html', 'application/json']);
			appendHeader(headers, 'Accept', 'text/plain', true);
			assert.equal(headers.get('Accept'), 'text/html, application/json, text/plain');
		});
		it('should handle appendHeader with plain object (no set or append)', async function () {
			const headers = {};

			appendHeader(headers, 'X-Custom', 'value1');
			assert.equal(headers['X-Custom'], 'value1');

			appendHeader(headers, 'X-Custom', 'value2');
			assert.equal(headers['X-Custom'], 'value1, value2');

			appendHeader(headers, 'X-Another', 'test');
			assert.equal(headers['X-Another'], 'test');
		});
		it('should handle mergeHeaders with Set-Cookie on target without append method', async function () {
			// Create a target Map (has set/get but no append)
			const target = new Map();
			target.set('existing', 'value');
			target.set('Set-Cookie', 'existing-cookie=value');

			// Source with Set-Cookie headers
			const source = new Headers();
			source.append('Set-Cookie', 'new-cookie1=value1');
			source.append('Set-Cookie', 'new-cookie2=value2');
			source.set('X-Custom', 'test');

			const result = mergeHeaders(target, source);

			// X-Custom should not overwrite existing (mergeHeaders doesn't overwrite)
			assert.equal(result.get('existing'), 'value');

			// X-Custom should be added (didn't exist in target)
			assert.equal(result.get('X-Custom'), 'test');

			// Set-Cookie should merge the arrays
			const cookies = result.get('Set-Cookie');
			assert.ok(Array.isArray(cookies), 'Should be an array');
			assert.equal(cookies.length, 3, 'Should have all 3 cookies');
			assert.equal(cookies[0], 'existing-cookie=value');
			assert.equal(cookies[1], 'new-cookie1=value1');
			assert.equal(cookies[2], 'new-cookie2=value2');
		});
		it('should handle mergeHeaders with Set-Cookie on target with append method', async function () {
			// Create a target Headers object (has append method)
			const target = new Headers();
			target.set('Existing', 'value');
			target.set('Set-Cookie', 'existing-cookie=value');

			// Source with Set-Cookie headers
			const source = new Headers();
			source.append('Set-Cookie', 'new-cookie1=value1');
			source.append('Set-Cookie', 'new-cookie2=value2');
			source.set('X-Custom', 'test');

			const result = mergeHeaders(target, source);

			// Existing should not be overwritten
			assert.equal(result.get('Existing'), 'value');

			// X-Custom should be added
			assert.equal(result.get('X-Custom'), 'test');

			// Set-Cookie should merge via append
			const cookies = result.get('Set-Cookie');
			assert.ok(Array.isArray(cookies), 'Should be an array');
			assert.equal(cookies.length, 3, 'Should have all 3 cookies');
			assert.equal(cookies[0], 'existing-cookie=value');
			assert.equal(cookies[1], 'new-cookie1=value1');
			assert.equal(cookies[2], 'new-cookie2=value2');
		});
		it('should handle mergeHeaders with plain object target', async function () {
			// Plain object without set/has methods - should be converted to Headers
			const target = { 'X-Existing': 'value' };

			const source = new Headers();
			source.set('X-New', 'test');

			const result = mergeHeaders(target, source);

			// Result should be a Headers object
			assert.ok(result.get);
			assert.ok(result.has);
			assert.equal(result.get('X-New'), 'test');
		});
		it('should handle mergeHeaders with single Set-Cookie value (not array)', async function () {
			// Target with single Set-Cookie value
			const target = new Headers();
			target.set('Set-Cookie', 'existing-cookie=value');

			// Source with single Set-Cookie value (not an array)
			const source = new Headers();
			source.set('Set-Cookie', 'new-cookie=value');

			const result = mergeHeaders(target, source);

			const cookies = result.get('Set-Cookie');
			assert.ok(Array.isArray(cookies), 'Should be an array');
			assert.equal(cookies.length, 2);
			assert.equal(cookies[0], 'existing-cookie=value');
			assert.equal(cookies[1], 'new-cookie=value');
		});
		it('should handle mergeHeaders with Map target and single existing Set-Cookie', async function () {
			// Map target with single Set-Cookie value (not array)
			const target = new Map();
			target.set('Set-Cookie', 'existing-cookie=value');

			// Source with Set-Cookie array
			const source = new Headers();
			source.append('Set-Cookie', 'new-cookie1=value1');
			source.append('Set-Cookie', 'new-cookie2=value2');

			const result = mergeHeaders(target, source);

			// Should merge single value with array values
			const cookies = result.get('Set-Cookie');
			assert.ok(Array.isArray(cookies), 'Should be an array');
			assert.equal(cookies.length, 3);
			assert.equal(cookies[0], 'existing-cookie=value');
			assert.equal(cookies[1], 'new-cookie1=value1');
			assert.equal(cookies[2], 'new-cookie2=value2');
		});
		it('should handle mergeHeaders with Map target and array existing Set-Cookie', async function () {
			// Map target with array Set-Cookie value
			const target = new Map();
			target.set('Set-Cookie', ['existing-cookie1=value1', 'existing-cookie2=value2']);

			// Source with Set-Cookie array
			const source = new Headers();
			source.append('Set-Cookie', 'new-cookie1=value1');
			source.append('Set-Cookie', 'new-cookie2=value2');

			const result = mergeHeaders(target, source);

			// Should merge arrays together
			const cookies = result.get('Set-Cookie');
			assert.ok(Array.isArray(cookies), 'Should be an array');
			assert.equal(cookies.length, 4);
			assert.equal(cookies[0], 'existing-cookie1=value1');
			assert.equal(cookies[1], 'existing-cookie2=value2');
			assert.equal(cookies[2], 'new-cookie1=value1');
			assert.equal(cookies[3], 'new-cookie2=value2');
		});
		it('should verify mergeHeaders returns the same target (modifies in place)', async function () {
			const target = new Headers();
			target.set('Existing', 'value');

			const source = new Headers();
			source.set('X-New', 'test');

			const result = mergeHeaders(target, source);

			// Verify result is the same object as target (modified in place)
			assert.strictEqual(result, target, 'mergeHeaders should return the same target object');
			assert.equal(target.get('X-New'), 'test', 'target should be modified in place');
		});
	});
});

describe('toWriteHeadHeaders', () => {
	it('converts an iterable Headers into a plain object (not nested tuples)', () => {
		const headers = new Headers();
		headers.set('Content-Type', 'application/json');
		headers.set('X-Custom', 'abc');
		const out = toWriteHeadHeaders(headers);
		assert.deepEqual(out, { 'Content-Type': 'application/json', 'X-Custom': 'abc' });
		// The whole point: an object, NOT the nested `[[name, value], …]` that `Array.from` would yield.
		assert.equal(Array.isArray(out), false);
	});

	it('converts a Map of [name, value] pairs into an object', () => {
		const out = toWriteHeadHeaders(
			new Map([
				['X-A', '1'],
				['X-B', '2'],
			])
		);
		assert.deepEqual(out, { 'X-A': '1', 'X-B': '2' });
	});

	it('passes a plain (non-iterable) object through unchanged', () => {
		const obj = { 'X-A': '1' };
		assert.strictEqual(toWriteHeadHeaders(obj), obj);
	});

	it('returns falsy headers as-is (writeHead then sets no headers)', () => {
		assert.strictEqual(toWriteHeadHeaders(undefined), undefined);
		assert.strictEqual(toWriteHeadHeaders(null), null);
	});

	it('regression: avoids the nested-tuple shape Array.from produced', () => {
		const headers = new Headers();
		headers.set('X-A', '1');
		// The previous code passed this to writeHead — a nested `[[name, value]]` list, which writeHead's
		// flat-array form reads as a header *name*, throwing "name must be of type string".
		const previous = Array.from(headers);
		assert.ok(Array.isArray(previous) && Array.isArray(previous[0]), 'Array.from yields nested tuples');
		// The fix yields a plain object instead.
		assert.deepEqual(toWriteHeadHeaders(headers), { 'X-A': '1' });
	});

	it('groups multi-valued headers (Set-Cookie) into arrays rather than last-wins', () => {
		// Headers iteration yields one entry per Set-Cookie value. Object.fromEntries collapses
		// duplicate keys last-wins, which broke `mergeHeaders preserves multiple Set-Cookie headers`.
		const headers = new Headers();
		headers.append('Set-Cookie', 'hdb-session=mock-session-id; Path=/; HttpOnly');
		headers.append('Set-Cookie', 'hdb-tracking=track123; Path=/; HttpOnly');
		headers.append('Set-Cookie', 'app-cookie1=value1; Path=/; HttpOnly');
		const out = toWriteHeadHeaders(headers);
		assert.ok(Array.isArray(out['Set-Cookie']), 'Set-Cookie value should be an array');
		assert.equal(out['Set-Cookie'].length, 3, `expected 3 Set-Cookie values, got ${out['Set-Cookie']?.length}`);
	});

	it('Set-Cookie array reaches the wire as separate header lines (round-trip)', async () => {
		// What the failing integration tests assert: every cookie shows up as its own header line.
		const http = require('node:http');
		const headers = new Headers();
		headers.append('Set-Cookie', 'a=1; Path=/');
		headers.append('Set-Cookie', 'b=2; Path=/');
		headers.append('Set-Cookie', 'c=3; Path=/');
		const server = http.createServer((req, res) => {
			res.writeHead(200, toWriteHeadHeaders(headers));
			res.end('ok');
		});
		try {
			await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
			const { port } = server.address();
			const res = await fetch(`http://127.0.0.1:${port}/`);
			const setCookies = res.headers.getSetCookie();
			assert.equal(setCookies.length, 3, `expected 3 Set-Cookie lines on the wire, got ${setCookies.length}`);
			assert.ok(setCookies.some((c) => c.includes('a=1')));
			assert.ok(setCookies.some((c) => c.includes('b=2')));
			assert.ok(setCookies.some((c) => c.includes('c=3')));
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it("its output is accepted by a live response's writeHead (round-trip)", async () => {
		const http = require('node:http');
		const headers = new Headers();
		headers.set('Content-Type', 'text/plain');
		headers.set('X-Custom', 'abc');
		const server = http.createServer((req, res) => {
			// Same call shape as server/http.ts; with the old Array.from form this 500s.
			res.writeHead(200, toWriteHeadHeaders(headers));
			res.end('ok');
		});
		try {
			await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
			const { port } = server.address();
			const res = await fetch(`http://127.0.0.1:${port}/`);
			assert.equal(res.status, 200);
			assert.equal(res.headers.get('content-type'), 'text/plain');
			assert.equal(res.headers.get('x-custom'), 'abc');
			assert.equal(await res.text(), 'ok');
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

describe('withSessionHeaders', () => {
	it("adds the session's headers beside the given ones, and leaves those as they are", () => {
		const given = { 'set-cookie': ['a=1', 'b=2'], 'X-A': '1' };
		const session = new SessionHeaders();
		assert.strictEqual(withSessionHeaders(given, session), given);
		assert.strictEqual(withSessionHeaders(given, undefined), given);
		session.headers = new Headers({ 'Set-Cookie': 'hdb-session=1', 'X-Hdb-Session': 'Secure' });
		assert.deepStrictEqual(withSessionHeaders(given, session), {
			'set-cookie': ['a=1', 'b=2', 'hdb-session=1'],
			'X-A': '1',
			'X-Hdb-Session': 'Secure',
		});
		assert.deepStrictEqual(given, { 'set-cookie': ['a=1', 'b=2'], 'X-A': '1' });
	});
});

describe('addVaryHeader', () => {
	it('sets Vary when absent', () => {
		const headers = new Headers();
		addVaryHeader(headers, 'Origin');
		assert.equal(headers.get('Vary'), 'Origin');
	});
	it('appends to an existing Vary value', () => {
		const headers = new Headers();
		headers.set('Vary', 'Accept, Accept-Encoding');
		addVaryHeader(headers, 'Origin');
		assert.equal(headers.get('Vary'), 'Accept, Accept-Encoding, Origin');
	});
	it('deduplicates case-insensitively', () => {
		const headers = new Headers();
		headers.set('Vary', 'Accept, origin');
		addVaryHeader(headers, 'Origin');
		assert.equal(headers.get('Vary'), 'Accept, origin');
	});
	it('is a no-op when Vary is *', () => {
		const headers = new Headers();
		headers.set('Vary', '*');
		addVaryHeader(headers, 'Authorization');
		assert.equal(headers.get('Vary'), '*');
	});
	it('handles an array-valued Vary', () => {
		const headers = new Headers();
		headers.set('Vary', 'Accept');
		headers.append('Vary', 'Accept-Encoding');
		addVaryHeader(headers, 'Cookie');
		assert.equal(headers.get('Vary'), 'Accept, Accept-Encoding, Cookie');
	});
});

describe('addVaryHeader matches split/trim/toLowerCase membership', () => {
	function referenceAddVary(existing, token) {
		if (!existing) return token;
		const existingString = Array.isArray(existing) ? existing.join(', ') : existing;
		for (const part of existingString.split(',')) {
			const trimmed = part.trim().toLowerCase();
			if (trimmed === token.toLowerCase() || trimmed === '*') return undefined;
		}
		return existingString + ', ' + token;
	}
	const varyValues = [
		'',
		'   ',
		',',
		'Accept, Accept-Encoding',
		'accept,accept-encoding',
		'Accept, *',
		' * ,Accept',
		'*x',
		'Authorizatio, Authorizations, Cookies, Origin-X',
		'\tAUTHORIZATION\t',
		'\u000bCookie\u000c',
		' Cookie',
		'Cookie ',
		'﻿Origin',
		'İ',
		'K',
		'Cookie, İ',
		'İ, Cookie',
		'Accept, Origin\u00a0',
		'Cooki\u00a0, Origi\u00a0',
		'Xooki\u00a0',
		'\u00a0Cooki',
		'Cookİe',
		'*\u00a0',
		'*    \u00a0',
		'Xoo\u212aie',
		'Coo\u212aie',
		'Accept, ~x, `y',
		'Accept,, Origin',
		['Accept', 'Origin'],
		['Accept', ' cookie '],
	];
	const tokens = ['Origin', 'Authorization', 'Cookie', 'Accept', 'accept-ENCODING', '^x', '@y', 'i̇', 'k', 'x', 'ab'];
	for (const vary of varyValues) {
		for (const token of tokens) {
			it(`${JSON.stringify(vary)} + ${JSON.stringify(token)}`, () => {
				const headers = new Headers();
				if (vary !== '') headers.set('vary', vary);
				addVaryHeader(headers, token);
				const expected = referenceAddVary(vary, token);
				assert.deepStrictEqual(headers.get('Vary'), expected ?? vary);
				const [name] = Map.prototype.get.call(headers, 'vary');
				assert.equal(name, expected === undefined ? 'vary' : 'Vary', 'an unchanged header keeps its name');
			});
		}
	}
});
