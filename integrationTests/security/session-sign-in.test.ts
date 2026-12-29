/**
 * Signing in on the application port starts a new session under an id of its own (security/auth.ts). A WebSocket, or an
 * event stream that has started, cannot send the cookie of a new session, so a login over one signs in only its
 * connection.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, notStrictEqual, strictEqual } from 'node:assert';
import { once } from 'node:events';
import { resolve } from 'node:path';
import WebSocket from 'ws';
import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';

const FIXTURE_PATH = resolve(import.meta.dirname, 'fixtures/session-sign-in');

// Bun answers with a server of its own on a port without WebSockets
for (const nativeBun of process.env.HARPER_RUNTIME === 'bun' ? [false, true] : [false]) {
	suite(`a sign-in starts a new session${nativeBun ? ' (Bun.serve)' : ''}`, (ctx: ContextWithHarper) => {
		let account: string;
		let username: string;
		let password: string;

		before(async () => {
			await setupHarperWithFixture(ctx, FIXTURE_PATH, {
				config: {
					authentication: { authorizeLocal: false },
					...(nativeBun && { http: { webSocket: false }, mqtt: { webSocket: false } }),
				},
			});
			account = new URL('/Account', ctx.harper.httpURL).href;
			({ username, password } = ctx.harper.admin);
		});
		after(() => teardownHarper(ctx));

		const cookiesOf = ({ headers }: Response) => headers.getSetCookie().map((value) => value.split(';')[0]);
		async function send(cookie: string, body?: object) {
			const response = await fetch(account, {
				method: body ? 'POST' : 'GET',
				headers: { 'Accept': 'application/json', 'Content-Type': 'application/json', 'Cookie': cookie },
				body: body && JSON.stringify(body),
				signal: AbortSignal.timeout(15_000),
			});
			return { cookies: cookiesOf(response), answer: await response.json() };
		}

		for (const signIn of ['login', 'update']) {
			test(`with ${signIn}(), and ends the one the browser brought`, async () => {
				const [, known] = (await send('', { cart: ['widget'] })).cookies;
				deepStrictEqual((await send(known)).answer, { username: null, cart: ['widget'] });

				const { cookies } = await send(known, { signIn, username, password });
				const [name] = known.split('=');
				deepStrictEqual(
					cookies.map((cookie) => cookie.split('=')[0]),
					['theme', name],
					"one session cookie, beside the application's own"
				);
				notStrictEqual(cookies[1], known);
				deepStrictEqual((await send(cookies[1])).answer, { username, cart: null });
				deepStrictEqual((await send(known)).answer, { username: null, cart: null });
			});
		}

		for (const [path, answer] of [
			['/answer', 'one object for every request'],
			['/error', 'one error for every request'],
			['/missing', 'nothing at this path'],
		]) {
			test(`whose cookie goes to that browser only, when the application has ${answer}`, async () => {
				async function cookiesFor(headers = {}) {
					const response = await fetch(new URL(path, account), { headers, signal: AbortSignal.timeout(15_000) });
					await response.text();
					const cacheControl = response.headers.get('Cache-Control') ?? '';
					strictEqual(cacheControl.includes('private'), 'X-Sign-In' in headers, 'what shared caches keep');
					return cookiesOf(response);
				}
				for (let i = 0; i < 2; i++) {
					const cookies = await cookiesFor({ 'X-Sign-In': JSON.stringify({ username, password }) });
					const session = cookies.pop()!;
					strictEqual((await send(session)).answer.username, username);
					deepStrictEqual(await cookiesFor(), cookies);
				}
			});
		}

		async function* webSocket(cookie: string) {
			const socket = new WebSocket(account.replace('http', 'ws'), {
				headers: { Accept: 'application/json', Cookie: cookie },
			});
			try {
				const signal = AbortSignal.timeout(15_000);
				await once(socket, 'open', { signal });
				socket.send(JSON.stringify({ username, password }));
				const [message] = await once(socket, 'message', { signal });
				yield message.toString();
			} finally {
				socket.terminate();
			}
		}
		async function* eventStream(cookie: string) {
			const response = await fetch(account, {
				headers: {
					'Accept': 'text/event-stream',
					'Cookie': cookie,
					'X-Credentials': JSON.stringify({ username, password }),
				},
				signal: AbortSignal.timeout(15_000),
			});
			deepStrictEqual(response.headers.getSetCookie(), []);
			for (const [, data] of (await response.text()).matchAll(/^data: ?(.*)$/gm)) yield data;
		}
		for (const connect of nativeBun ? [eventStream] : [webSocket, eventStream]) {
			test(`but not over a ${connect.name}, where login() signs in only the connection`, async () => {
				const [, cookie] = (await send('', { cart: ['widget'] })).cookies;
				let answer: string;
				for await (answer of connect(cookie));
				deepStrictEqual(JSON.parse(answer), { username, cart: ['widget'] });
				deepStrictEqual((await send(cookie)).answer, { username: null, cart: ['widget'] });
			});
		}
	});
}
