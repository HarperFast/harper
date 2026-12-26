'use strict';

const assert = require('node:assert');
const { earlierSessionCookiePrefix, sessionCookiePrefix } = require('#src/security/sessionCookie');

const HOSTS = [
	'a.b.example',
	'a-b.example',
	'a_b.example',
	'a.b-example',
	'a.b_example',
	'a.b.example:8443',
	'a.b.example_8443',
	'a-b.example:8443',
	'a%2Eb.example',
	'localhost',
	'localhost:9925',
	'localhost-9925',
	'localhost_9925',
	'127.0.0.1:9925',
	'[::1]:9925',
	'null',
];

describe('sessionCookiePrefix', () => {
	it('gives every host and port a name of its own', () => {
		assert.strictEqual(new Set(HOSTS.map((host) => sessionCookiePrefix(host))).size, HOSTS.length);
	});

	it('names an Origin as it names the same Host', () => {
		for (const host of HOSTS) {
			assert.strictEqual(sessionCookiePrefix(`https://${host}`), sessionCookiePrefix(host));
			assert.strictEqual(sessionCookiePrefix(`http://${host}`), sessionCookiePrefix(host));
		}
	});

	it('gives no host a name that earlier releases gave another', () => {
		assert.strictEqual(earlierSessionCookiePrefix('https://a.b.example:8443'), 'a_b.example:8443-hdb-session=');
		for (const host of HOSTS)
			for (const other of HOSTS)
				if (other !== host)
					assert.notStrictEqual(sessionCookiePrefix(host), earlierSessionCookiePrefix(other), `${host}, ${other}`);
	});

	it('builds a valid cookie name that ends in hdb-session', () => {
		for (const host of HOSTS) assert.match(sessionCookiePrefix(host), /^[\w!#$%&'*+.^`|~-]+-hdb-session=$/);
		assert.strictEqual(sessionCookiePrefix(undefined), 'hdb-session=');
	});
});
