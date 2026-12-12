/**
 * `wholeTransactions` over a REST WebSocket: a component resource's `connect()` opts in, the replay ends with
 * `replayed`, and live transactions follow with `end_txn`. A start below the retained history is refused at
 * connection, as a checked resume's is.
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import WebSocket from 'ws';

import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient } from '../apiTests/utils/client.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'websocket-whole-transactions');

suite('wholeTransactions over a REST WebSocket', (ctx: ContextWithHarper) => {
	let client: ReturnType<typeof createApiClient>;
	let wsBase = '';
	const sockets: WebSocket[] = [];

	function open(path: string) {
		const ws = new WebSocket(`${wsBase}${path}`, {
			headers: { 'Authorization': client.headers.Authorization, 'Content-Type': 'application/json' },
			rejectUnauthorized: false,
		});
		sockets.push(ws);
		const messages: any[] = [];
		ws.on('message', (data: Buffer) => messages.push(JSON.parse(data.toString())));
		const closed = new Promise<{ code: number; reason: string }>((resolveClosed) =>
			ws.on('close', (code, reason) => resolveClosed({ code, reason: reason.toString() }))
		);
		ws.on('error', () => {});
		return { ws, messages, closed };
	}

	async function until(condition: () => boolean, what: string, timeoutMs = 10_000) {
		const deadline = Date.now() + timeoutMs;
		while (!condition()) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
			await sleep(20);
		}
	}

	const insert = (ids: string[]) =>
		client
			.req()
			.send({ operation: 'insert', database: 'data', table: 'Item', records: ids.map((id) => ({ id, name: id })) })
			.expect(200);

	const shape = (messages: any[]) =>
		messages.map((message) => (message.type === 'end_txn' || message.type === 'replayed' ? message.type : message.id));

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, { config: {}, env: {} });
		client = createApiClient(ctx.harper);
		wsBase = client.restURL.replace(/^http/, 'ws');
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			try {
				if ((await client.reqRest('/Item/').timeout(3000)).status !== 404) break;
			} catch {
				/* not ready */
			}
			await sleep(250);
		}
	});

	after(async () => {
		for (const ws of sockets) ws.terminate();
		await teardownHarper(ctx);
	});

	test('replays whole transactions from a position, then sends replayed, then live transactions', async () => {
		const since = Date.now() - 1;
		await insert(['a', 'b']);
		await insert(['c']);
		const { messages } = open(`/Changes/?since=${since}`);
		await until(() => messages.some((message) => message.type === 'replayed'), 'replayed');
		deepStrictEqual(shape(messages), ['a', 'b', 'c', 'replayed']);
		strictEqual(typeof messages[3].through, 'number');
		ok(messages[3].through >= messages[2].localTime);
		await insert(['d', 'e']);
		await until(() => messages.at(-1)?.type === 'end_txn', 'the live end_txn');
		deepStrictEqual(shape(messages), ['a', 'b', 'c', 'replayed', 'd', 'e', 'end_txn']);
	});

	test('refuses a position below the retained history at connection', { timeout: 10_000 }, async () => {
		const { closed } = open('/Changes/?since=0');
		const { reason } = await closed;
		ok(reason.includes('ResumeHistoryUnavailableError'), reason);
	});
});
