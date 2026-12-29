const assert = require('node:assert');
const { nonLocalHeader } = require('#src/security/localTrust');

const LINK = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };

describe('nonLocalHeader', function () {
	const local = [
		['curl to localhost', { host: 'localhost:9925' }],
		['curl to 127.0.0.1', { host: '127.0.0.1:9925' }],
		['another loopback address', { host: '127.1.2.3:9925' }],
		['IPv6 loopback', { host: '[::1]:9925' }],
		['a localhost subdomain', { host: 'app.localhost:9926' }],
		['a deeper localhost subdomain', { host: 'api.my-app.localhost:9926' }],
		['a host in any case', { host: 'LocalHost:9925' }],
		['HTTP/1.0 without a Host', {}],
		['HTTP/2', { ':authority': 'localhost:9925' }],
		['IPv6 loopback as Node writes it over HTTP/2', { ':authority': '::1:9925' }],
		['HTTP/2 with a Host as well', { ':authority': 'localhost:9925', 'host': 'localhost:9925' }],
		[
			'a page Harper serves',
			{ 'host': 'localhost:9925', 'origin': 'http://localhost:9925', 'sec-fetch-site': 'same-origin' },
		],
		[
			'a frontend dev server',
			{ 'host': 'localhost:9926', 'origin': 'http://localhost:5173', 'sec-fetch-site': 'same-site' },
		],
		[
			'127.0.0.1 to localhost',
			{ 'host': 'localhost', 'origin': 'http://127.0.0.1:5173', 'sec-fetch-site': 'cross-site' },
		],
		['a read from a page Harper serves', { 'host': 'localhost:9925', 'sec-fetch-site': 'same-origin' }],
		[
			'a form on a page with a no-referrer policy',
			{ 'host': 'localhost:9925', 'origin': 'null', 'sec-fetch-site': 'same-origin' },
		],
		['an https localhost page', { host: 'localhost:9926', origin: 'https://localhost:3000' }],
		['an address typed into the browser', { ...LINK, 'host': 'localhost:9926', 'sec-fetch-site': 'none' }],
		['an image on a frontend dev server', { 'host': 'localhost:9926', 'sec-fetch-site': 'same-site' }],
	];
	for (const [name, headers] of local) {
		it(`finds nothing in ${name}`, function () {
			assert.strictEqual(nonLocalHeader('POST', headers), undefined);
		});
	}

	const host = 'localhost:9925';
	const remote = [
		['another site', { host, origin: 'https://example.com' }, 'origin'],
		['an opaque origin', { host, origin: 'null' }, 'origin'],
		['an opaque origin on another site', { host, 'origin': 'null', 'sec-fetch-site': 'cross-site' }, 'origin'],
		['an opaque origin on another port', { host, 'origin': 'null', 'sec-fetch-site': 'same-site' }, 'origin'],
		['a host that starts like localhost', { host, origin: 'http://localhost.example.com' }],
		['a host that ends like localhost', { host, origin: 'http://notlocalhost' }],
		['a host that starts like loopback', { host, origin: 'http://127.0.0.1.example.com' }],
		['localhost as user info', { host, origin: 'http://localhost@example.com' }],
		['a page on an IPv6 address', { host, origin: 'http://[2001:db8::1]:3000' }],
		['a browser extension', { host, origin: 'chrome-extension://localhost' }],
		['two origins', { host, origin: 'http://localhost, https://example.com' }],
		['two origins, the local one last', { host, origin: 'https://example.com, http://localhost' }],
		['a name that resolves to loopback', { host: 'example.com:9925' }, 'host'],
		['an IPv6 address that ends like loopback', { host: '2001:db8::1' }, 'host'],
		['a name that starts like localhost', { host: 'localhost.example.com:9925' }],
		['a name that ends like localhost', { host: 'notlocalhost:9925' }],
		['such a name as its own origin', { host: 'example.com', origin: 'http://example.com' }, 'host'],
		['such a name reading from itself', { 'host': 'example.com', 'sec-fetch-site': 'same-origin' }, 'host'],
		[
			'a form on such a name with a no-referrer policy',
			{ 'host': 'example.com', 'origin': 'null', 'sec-fetch-site': 'same-origin' },
			'host',
		],
		['such a name over HTTP/2', { ':authority': 'example.com' }, ':authority'],
		['such a name beside a local authority', { ':authority': host, 'host': 'example.com' }, 'host'],
		['such a name beside a local Host', { ':authority': 'example.com', host }, ':authority'],
		['an empty authority', { ':authority': '', host }, ':authority'],
		['an empty Host', { host: '' }, 'host'],
		['an empty origin', { host, origin: '' }, 'origin'],
		['the unspecified address', { host: '0.0.0.0:9925' }, 'host'],
		['a cross-site subresource', { host, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }],
		['a cross-site frame', { host, ...LINK, 'sec-fetch-dest': 'iframe' }],
		['a cross-site embed', { host, ...LINK, 'sec-fetch-dest': 'embed' }],
		['a cross-site document that is not a navigation', { host, ...LINK, 'sec-fetch-mode': 'no-cors' }],
		['a repeated Sec-Fetch-Site', { host, 'sec-fetch-site': 'cross-site, cross-site' }, 'sec-fetch-site'],
		['a repeated Sec-Fetch-Site on uWebSockets', { host, 'sec-fetch-site': ['same-origin', 'cross-site'] }],
		['a repeated Host on uWebSockets', { host: [host, 'example.com'] }, 'host'],
	];
	for (const [name, headers, expected] of remote) {
		it(`names the header that shows ${name}`, function () {
			const header = nonLocalHeader('GET', headers);
			if (expected) assert.strictEqual(header, expected);
			else assert.ok(header, 'expected a header');
		});
	}

	it('lets a link on another site open a local page, but not submit to one', function () {
		assert.strictEqual(nonLocalHeader('GET', { host, ...LINK }), undefined);
		assert.strictEqual(nonLocalHeader('POST', { host, ...LINK }), 'sec-fetch-site');
	});
});
