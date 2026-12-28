import { suite, test, before, after } from 'node:test';
import { ok, strictEqual, deepStrictEqual } from 'node:assert';
import { readFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import WebSocket from 'ws';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';

const FIXTURE_PATH = resolve(import.meta.dirname, 'ipv6-local-trust');
const USER_INFO = JSON.stringify({ operation: 'user_info' });
const JSON_BODY = { 'Content-Type': 'application/json' };
const FORM_BODY = { 'Content-Type': 'multipart/form-data; boundary=form' };
const USER_INFO_FORM = '--form\r\nContent-Disposition: form-data; name="operation"\r\n\r\nuser_info\r\n--form--\r\n';

const LOCAL_SOURCES: [string, OutgoingHttpHeaders][] = [
	['no browser headers', {}],
	['a localhost page on another port', { 'Origin': 'http://localhost:5173', 'Sec-Fetch-Site': 'same-site' }],
];
const OTHER_SOURCES: [string, OutgoingHttpHeaders][] = [
	['another site', { 'Origin': 'https://example.com', 'Sec-Fetch-Site': 'cross-site' }],
	['an opaque origin', { 'Origin': 'null', 'Sec-Fetch-Site': 'cross-site' }],
	['a name that resolves to loopback', { Host: 'example.com' }],
	['a container that reaches its host', { Host: 'host.docker.internal:9925' }],
	['a cross-site subresource', { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors' }],
];
const FOLLOWED_LINK = { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };

function send(
	url: string,
	method: string,
	headers: OutgoingHttpHeaders,
	body?: string,
	localAddress?: string
): Promise<[number, any, IncomingHttpHeaders]> {
	return new Promise((resolveResponse, reject) => {
		const options = { method, headers: { Accept: 'application/json', ...headers }, agent: false, localAddress };
		const req = request(url, options, (res) => {
			let text = '';
			res.setEncoding('utf8');
			res.on('data', (chunk) => (text += chunk));
			res.on('error', reject);
			res.on('end', () => {
				try {
					resolveResponse([res.statusCode!, text && JSON.parse(text), res.headers]);
				} catch {
					reject(new Error(`${res.statusCode} from ${url}: ${text}`));
				}
			});
		});
		req.on('error', reject);
		req.setTimeout(15_000, () => req.destroy(new Error(`no response from ${url}`)));
		req.end(body);
	});
}

function webSocketUser(url: string, headers: OutgoingHttpHeaders): Promise<string | null> {
	return new Promise((resolveUser, reject) => {
		const socket = new WebSocket(url, { headers: { Accept: 'application/json', ...headers } as any });
		const timer = setTimeout(() => socket.terminate(), 15_000);
		socket.once('message', (data) => {
			try {
				resolveUser(JSON.parse(data.toString()).username);
			} catch {
				reject(new Error(`WebSocket message from ${url}: ${data}`));
			}
			socket.terminate();
		});
		socket.once('error', reject);
		socket.once('close', (code) => {
			clearTimeout(timer);
			reject(new Error(`WebSocket closed before a message: ${code}`));
		});
	});
}

suite('authorizeLocal covers only requests sent from this machine', (ctx: ContextWithHarper) => {
	let operations: string;
	let whoAmI: string;

	before(async () => {
		// cacheTTL is also how often authentication clears its caches, which must not include the warnings already given
		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: { authentication: { authorizeLocal: true, cacheTTL: 50 } },
		});
		operations = ctx.harper.operationsAPIURL;
		whoAmI = new URL('/WhoAmI/', ctx.harper.httpURL).href;
	});
	after(() => teardownHarper(ctx));

	for (const [name, headers] of LOCAL_SOURCES) {
		test(`${name}: the local user`, async () => {
			for (const [type, body] of [
				[JSON_BODY, USER_INFO],
				[FORM_BODY, USER_INFO_FORM],
			] as const) {
				const [status, user] = await send(operations, 'POST', { ...type, ...headers }, body);
				deepStrictEqual([status, user.username], [200, 'local']);
			}
			const [status, user] = await send(whoAmI, 'GET', headers);
			deepStrictEqual([status, user.username], [200, 'local']);
			strictEqual(await webSocketUser(whoAmI.replace('http', 'ws'), headers), 'local');
		});
	}

	for (const [name, headers] of OTHER_SOURCES) {
		test(`${name}: no user without credentials`, async () => {
			for (const [type, body] of [
				[JSON_BODY, USER_INFO],
				[FORM_BODY, USER_INFO_FORM],
			] as const) {
				const [status, refusal] = await send(operations, 'POST', { ...type, ...headers }, body);
				deepStrictEqual([status, refusal.error], [401, 'Must login']);
			}
			const [status, user] = await send(whoAmI, 'GET', headers);
			deepStrictEqual([status, user.username], [200, null]);
			strictEqual(await webSocketUser(whoAmI.replace('http', 'ws'), headers), null);
		});

		test(`${name}: the named user with credentials`, async () => {
			const { username, password } = ctx.harper.admin;
			const Authorization = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
			const [status, user] = await send(operations, 'POST', { ...JSON_BODY, ...headers, Authorization }, USER_INFO);
			deepStrictEqual([status, user.username], [200, username]);
		});
	}

	test('a link on another site opens a page as the local user, but cannot submit', async () => {
		const [status, user] = await send(whoAmI, 'GET', FOLLOWED_LINK);
		deepStrictEqual([status, user.username], [200, 'local']);
		const [refused] = await send(operations, 'POST', { ...JSON_BODY, ...FOLLOWED_LINK }, USER_INFO);
		strictEqual(refused, 401);
	});

	test('a cache can tell an answer to the local user from one without a user', async () => {
		for (const [headers, expected] of [
			[{}, 'local'],
			[{ 'Sec-Fetch-Site': 'cross-site' }, null],
		] as const) {
			const [, user, { vary }] = await send(whoAmI, 'GET', headers);
			strictEqual(user.username, expected);
			for (const name of ['Origin', 'Sec-Fetch-Site', 'Sec-Fetch-Mode', 'Sec-Fetch-Dest'])
				ok(vary?.split(', ').includes(name), `${vary} without ${name}`);
		}
	});

	test(
		'a cache can tell an answer to a removed user from one to the local user',
		{ skip: process.env.HARPER_RUNTIME === 'bun' && 'Bun Operations API does not provide the login session helper' },
		async () => {
			const username = 'removed_local_cookie';
			const password = 'Local-trust-test!';
			const operation = async (body: object, headers = {}) => {
				const [status, result, responseHeaders] = await send(
					operations,
					'POST',
					{ ...JSON_BODY, ...headers },
					JSON.stringify(body)
				);
				strictEqual(status, 200, JSON.stringify(result));
				return responseHeaders;
			};
			const Origin = new URL(whoAmI).origin;
			await operation({ operation: 'add_role', role: username, permission: { super_user: false } });
			await operation({ operation: 'add_user', username, password, role: username, active: true });
			const login = await operation({ operation: 'login', username, password }, { Origin });
			const Cookie = login['set-cookie']!.map((value) => value.split(';')[0]).join('; ');
			strictEqual((await send(whoAmI, 'GET', { Origin, Cookie }))[1].username, username);
			await operation({ operation: 'drop_user', username });

			const [, refused, { vary }] = await send(whoAmI, 'GET', { Origin, Cookie });
			strictEqual(refused.username, null);
			ok(vary?.split(', ').includes('Cookie'), `${vary} without Cookie`);
			strictEqual((await send(whoAmI, 'GET', { Origin }))[1].username, 'local');
		}
	);

	// isLocalPeerAddress() accepts only 127.0.0.x, so on Linux the rest of 127.0.0.0/8 can stand in for another machine
	test(
		'a client on another machine that names localhost: no user',
		{ skip: process.platform !== 'linux' && 'only Linux can connect from all of 127.0.0.0/8' },
		async () => {
			const headers = { ...JSON_BODY, Host: 'localhost' };
			const [status, refusal] = await send(operations, 'POST', headers, USER_INFO, '127.1.0.1');
			deepStrictEqual([status, refusal.error], [401, 'Must login']);
			const [, user] = await send(whoAmI, 'GET', { Host: 'localhost' }, undefined, '127.1.0.1');
			strictEqual(user.username, null);
		}
	);

	test('each thread warns once about each header, without its value', async () => {
		for (const name of ['first', 'second', 'third']) {
			for (const source of [
				{ Host: `${name}.example.com` },
				{ Origin: `https://${name}.example.com` },
				{ 'Sec-Fetch-Site': `cross-site, ${name}.example.com` },
			]) {
				await send(operations, 'POST', { ...JSON_BODY, ...source }, USER_INFO);
			}
			await sleep(100); // longer than the cacheTTL
		}
		await sleep(1000); // time for a repeated warning to reach the file
		const logFile = join(ctx.harper.logDir ?? join(ctx.harper.dataRootDir, 'log'), 'hdb.log');
		const warnings = readFileSync(logFile, 'utf8').match(/\[[^\]]+\].*authorizeLocal does not cover.*$/gm) ?? [];
		for (const header of ['host', 'origin', 'sec-fetch-site']) {
			ok(
				warnings.some((line) => line.includes(`"${header}"`)),
				`no warning about ${header}`
			);
		}
		deepStrictEqual(warnings, [...new Set(warnings)]);
		ok(!warnings.join('\n').includes('example.com'), 'a header value was logged');
	});
});
