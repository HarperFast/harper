import assert from 'node:assert';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isLeaderAuthFailure, postToLeader, readLeaderResponse } from '#src/pro/cloneNode/leaderHTTP';
import {
	closeLeaderSession,
	LEADER_SESSION_MIN_LIFETIME_MS,
	openLeaderSession,
	parseSessionCookie,
	readSavedLeaderSession,
	readUnclosedLeaderSessions,
	removeSavedLeaderSession,
	renewLeaderSession,
	saveLeaderSession,
	saveUnclosedLeaderSessions,
	sessionCookieFor,
} from '#src/pro/cloneNode/leaderSession';

describe('leaderSession', () => {
	let server;
	let url;
	let received;
	let handle;

	before(async () => {
		server = createServer(async (request, response) => {
			let body = '';
			for await (const chunk of request) body += chunk;
			const parsed = JSON.parse(body);
			received.push({
				operation: parsed,
				authorization: request.headers.authorization,
				cookie: request.headers.cookie,
				host: request.headers.host,
			});
			handle(parsed, request, response);
		});
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		url = `http://127.0.0.1:${server.address().port}`;
	});

	beforeEach(() => {
		received = [];
	});

	after(() => {
		server.closeAllConnections();
		server.close();
	});

	const json = (response, statusCode, body, headers = {}) => {
		response.writeHead(statusCode, { 'Content-Type': 'application/json', ...headers });
		response.end(JSON.stringify(body));
	};
	const leader =
		({ setCookie, ticket = 'ticket-jwt' } = {}) =>
		(operation, request, response) => {
			if (operation.operation === 'create_authentication_tokens')
				return json(response, 200, { operation_token: ticket });
			if (operation.operation === 'login')
				return json(response, 200, { message: 'Login successful' }, setCookie ? { 'Set-Cookie': setCookie } : {});
			return json(response, 200, { message: 'ok' });
		};

	it('names the cookie after the target host, as this release and the ones before it do', () => {
		assert.strictEqual(
			sessionCookieFor('http://10.0.0.5:9925', 'abc'),
			'10.0.0.5%3A9925-hdb-session=abc; 10_0.0.5:9925-hdb-session=abc'
		);
		assert.strictEqual(
			sessionCookieFor('wss://leader.example:9933', 'abc'),
			'leader.example%3A9933-hdb-session=abc; leader_example:9933-hdb-session=abc'
		);
	});

	it('reads the session id and expiry from Set-Cookie', () => {
		const parsed = parseSessionCookie([
			'other=1; Path=/',
			'127.0.0.1%3A9925-hdb-session=sid-1; Path=/; Expires=Tue, 01 Oct 8307 19:33:20 GMT; HttpOnly',
		]);
		assert.strictEqual(parsed.sessionId, 'sid-1');
		assert.strictEqual(parsed.expiresAt, Date.parse('Tue, 01 Oct 8307 19:33:20 GMT'));
		assert.strictEqual(parseSessionCookie(undefined), undefined);
		assert.strictEqual(parseSessionCookie('hdb-session=; Path=/'), undefined);
	});

	it('trades the bearer for a login ticket, then the ticket for a session', async () => {
		handle = leader({ setCookie: '127_0.0.1-hdb-session=sid-2; Path=/; Expires=Tue, 01 Oct 8307 19:33:20 GMT' });
		const opened = await openLeaderSession({ url, authorization: 'Bearer boot', rejectUnauthorized: true });
		assert.deepStrictEqual(opened, { sessionId: 'sid-2', expiresAt: undefined }, 'the default expiry is no expiry');
		assert.deepStrictEqual(received[0].operation, { operation: 'create_authentication_tokens', purpose: 'login' });
		assert.strictEqual(received[0].authorization, 'Bearer boot');
		assert.deepStrictEqual(received[1].operation, { operation: 'login', token: 'ticket-jwt' });
		assert.strictEqual(received[1].authorization, undefined);
	});

	it('keeps the token when the leader sets no session cookie', async () => {
		handle = leader();
		const opened = await openLeaderSession({ url, authorization: 'Bearer boot', rejectUnauthorized: true });
		assert.match(opened.reason, /sessions disabled/);
	});

	it('reports a finite expiry so the clone can renew before it', async () => {
		const now = Date.parse('2026-12-17T00:00:00Z');
		const expires = new Date(now + 60 * 60 * 1000);
		handle = leader({ setCookie: `127_0.0.1-hdb-session=sid-5; Path=/; Expires=${expires.toUTCString()}` });
		const opened = await openLeaderSession({ url, authorization: 'Bearer boot', rejectUnauthorized: true }, now);
		assert.deepStrictEqual(opened, { sessionId: 'sid-5', expiresAt: expires.getTime() });
	});

	it('renews with the current session, sending no bearer', async () => {
		handle = leader({ setCookie: '127_0.0.1-hdb-session=sid-7; Path=/' });
		const renewed = await renewLeaderSession(url, 'sid-6', true);
		assert.deepStrictEqual(renewed, { sessionId: 'sid-7', expiresAt: undefined });
		assert.deepStrictEqual(received[0].operation, { operation: 'create_authentication_tokens', purpose: 'login' });
		assert.strictEqual(received[0].cookie, sessionCookieFor(url, 'sid-6'));
		assert.strictEqual(received[0].authorization, undefined);
	});

	it('keeps the token when the leader expires sessions too soon to renew', async () => {
		const now = Date.parse('2026-12-17T00:00:00Z');
		const soon = new Date(now + LEADER_SESSION_MIN_LIFETIME_MS - 1000).toUTCString();
		handle = leader({ setCookie: `127_0.0.1-hdb-session=sid-3; Path=/; Expires=${soon}` });
		const opened = await openLeaderSession({ url, authorization: 'Bearer boot', rejectUnauthorized: true }, now);
		assert.match(opened.reason, /expire at/);
	});

	it('fails with the leader status when the bearer is rejected', async () => {
		handle = (operation, request, response) => json(response, 401, { error: 'token expired' });
		await assert.rejects(openLeaderSession({ url, authorization: 'Bearer old', rejectUnauthorized: true }), (error) =>
			isLeaderAuthFailure(error)
		);
	});

	it('logs out with the session cookie only', async () => {
		handle = leader();
		await closeLeaderSession(url, 'sid-4', true);
		assert.deepStrictEqual(received[0].operation, { operation: 'logout' });
		assert.strictEqual(received[0].cookie, sessionCookieFor(url, 'sid-4'));
		assert.strictEqual(received[0].authorization, undefined);
	});

	it('sends the cookie in place of the bearer, and keeps the status of a refusal', async () => {
		handle = (operation, request, response) => json(response, 403, { error: 'forbidden' });
		const error = await readLeaderResponse(
			await postToLeader(
				{ url, cookie: 'c=1', authorization: 'Bearer old', rejectUnauthorized: true },
				{ operation: 'x' }
			)
		).catch((caught) => caught);
		assert.strictEqual(error.statusCode, 403);
		assert.ok(!isLeaderAuthFailure(error), 'a permission refusal is not a rejected credential');
		assert.ok(isLeaderAuthFailure({ statusCode: 401 }));
		assert.strictEqual(received[0].cookie, 'c=1');
		assert.strictEqual(received[0].authorization, undefined);
		assert.ok(!isLeaderAuthFailure({ statusCode: 409 }));
		assert.ok(!isLeaderAuthFailure(new Error('socket hang up')));
	});

	describe('saved session', () => {
		let directory;
		let file;
		beforeEach(() => {
			directory = mkdtempSync(join(tmpdir(), 'leader-session-'));
			file = join(directory, 'tmp', 'clone-leader-session.json');
		});
		afterEach(() => rmSync(directory, { recursive: true, force: true }));

		it('round-trips for the same leader only, readable by the owner alone', () => {
			saveLeaderSession(file, { leaderURL: 'http://a:9925', sessionId: 's', createdAt: 1 });
			assert.deepStrictEqual(readSavedLeaderSession(file, 'http://a:9925'), {
				leaderURL: 'http://a:9925',
				sessionId: 's',
				createdAt: 1,
			});
			assert.strictEqual(readSavedLeaderSession(file, 'http://b:9925'), undefined);
			assert.strictEqual(readSavedLeaderSession(file).sessionId, 's', 'any leader without a URL');
			if (process.platform !== 'win32') assert.strictEqual(statSync(file).mode & 0o777, 0o600);
			removeSavedLeaderSession(file);
			assert.strictEqual(readSavedLeaderSession(file, 'http://a:9925'), undefined);
		});

		it('ignores a missing, torn or empty file', () => {
			assert.strictEqual(readSavedLeaderSession(file, 'http://a:9925'), undefined);
			saveLeaderSession(file, { leaderURL: 'http://a:9925', sessionId: '', createdAt: 1 });
			assert.strictEqual(readSavedLeaderSession(file, 'http://a:9925'), undefined);
			writeFileSync(file, '{"leaderURL":"http://a:99');
			assert.strictEqual(readSavedLeaderSession(file, 'http://a:9925'), undefined);
		});

		it('ignores a saved session past its expiry', () => {
			saveLeaderSession(file, { leaderURL: 'http://a:9925', sessionId: 's', createdAt: 1, expiresAt: Date.now() - 1 });
			assert.strictEqual(readSavedLeaderSession(file, 'http://a:9925'), undefined);
			saveLeaderSession(file, {
				leaderURL: 'http://a:9925',
				sessionId: 's',
				createdAt: 1,
				expiresAt: Date.now() + 60_000,
			});
			assert.strictEqual(readSavedLeaderSession(file, 'http://a:9925').sessionId, 's');
		});
	});
});

describe('the sessions left to close', () => {
	let directory;
	beforeEach(() => (directory = mkdtempSync(join(tmpdir(), 'clone-unclosed-'))));
	afterEach(() => rmSync(directory, { recursive: true, force: true }));

	it('reads back what it saved, dropping expired and malformed entries', () => {
		const path = join(directory, 'tmp', 'unclosed.json');
		const live = { leaderURL: 'https://a:9925', sessionId: 'live', createdAt: 1 };
		const expired = { leaderURL: 'https://a:9925', sessionId: 'old', createdAt: 1, expiresAt: 10 };
		saveUnclosedLeaderSessions(path, [live, expired, { sessionId: 'no-url' }]);
		assert.deepEqual(readUnclosedLeaderSessions(path, 100), [live]);
		assert.equal(statSync(path).mode & 0o777, 0o600);
	});

	it('stops retrying a session 30 days after it was recorded', () => {
		const path = join(directory, 'unclosed.json');
		const day = 24 * 60 * 60 * 1000;
		const recent = { leaderURL: 'https://a:9925', sessionId: 'recent', createdAt: 25 * day };
		saveUnclosedLeaderSessions(path, [{ leaderURL: 'https://a:9925', sessionId: 'stale', createdAt: 1 }, recent]);
		assert.deepEqual(readUnclosedLeaderSessions(path, 31 * day), [recent]);
	});

	it('removes the file once nothing is left to close', () => {
		const path = join(directory, 'unclosed.json');
		saveUnclosedLeaderSessions(path, [{ leaderURL: 'https://a:9925', sessionId: 's', createdAt: 1 }]);
		saveUnclosedLeaderSessions(path, []);
		assert.equal(existsSync(path), false);
		assert.deepEqual(readUnclosedLeaderSessions(path), []);
	});
});
