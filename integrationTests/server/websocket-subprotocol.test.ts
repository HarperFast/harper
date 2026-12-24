import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, strictEqual } from 'node:assert';
import { cp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import WebSocket from 'ws';
import mqttPacket from 'mqtt-packet';

import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
// @ts-expect-error utils/client.mjs has no type declarations; runtime resolves fine
import { createApiClient } from '../apiTests/utils/client.mjs';
// @ts-expect-error utils/lifecycle.mjs has no type declarations; runtime resolves fine
import { restartHttpWorkers } from '../apiTests/utils/lifecycle.mjs';

const FIXTURE_PATH = resolve(import.meta.dirname, 'websocket-subprotocol');
const SECOND_APPLICATION_PATH = resolve(import.meta.dirname, 'websocket-subprotocol-second');
const MESSAGE_TOO_BIG = 1009;

suite('WebSocket subprotocols and unread messages', (ctx: ContextWithHarper) => {
	let wsBase = '';
	let auth = '';
	const sockets: WebSocket[] = [];

	function open(
		path: string,
		offer: string[]
	): Promise<WebSocket & { received: Buffer[]; closed: Promise<{ code: number; reason: string }> }> {
		const ws = new WebSocket(`${wsBase}${path}`, offer, {
			headers: { 'Authorization': auth, 'Content-Type': 'application/json' },
			rejectUnauthorized: false,
		}) as WebSocket & { received: Buffer[]; closed: Promise<{ code: number; reason: string }> };
		sockets.push(ws);
		ws.received = [];
		ws.on('message', (data: Buffer) => ws.received.push(data));
		ws.closed = new Promise((resolveClosed) =>
			ws.on('close', (code, reason) => resolveClosed({ code, reason: reason.toString() }))
		);
		return new Promise((resolveOpen, reject) => {
			ws.once('open', () => resolveOpen(ws));
			ws.once('error', reject);
		});
	}

	async function until(condition: () => boolean, what: string, timeoutMs = 10_000) {
		const deadline = Date.now() + timeoutMs;
		while (!condition()) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
			await sleep(20);
		}
	}

	before(async () => {
		await setupHarperWithFixture(ctx, FIXTURE_PATH, { config: {}, env: {} });
		const client = createApiClient(ctx.harper);
		wsBase = client.restURL.replace(/^http/, 'ws');
		auth = client.headers.Authorization as string;
		const deadline = Date.now() + 30_000;
		while (Date.now() < deadline) {
			try {
				if ((await client.reqRest('/Quiet/').timeout(3000)).status !== 404) break;
			} catch {
				/* not ready */
			}
			await sleep(250);
		}
		await cp(SECOND_APPLICATION_PATH, join(ctx.harper.dataRootDir, 'components', 'websocket-subprotocol-second'), {
			recursive: true,
		});
		await restartHttpWorkers(client, '/SecondProtocol/');
	});

	after(async () => {
		for (const ws of sockets) ws.terminate();
		await teardownHarper(ctx);
	});

	test('answers the registered token from a multi-token offer, and the resource reads it', async () => {
		const ws = await open('/Protocol/', ['legacy', 'harper-test']);
		strictEqual(ws.protocol, 'harper-test');
		await until(() => ws.received.length > 0, 'the resource to report its protocol');
		deepStrictEqual(JSON.parse(ws.received[0].toString()), { protocol: 'harper-test' });
	});

	test('answers the token of a second application on the same REST route', async () => {
		const ws = await open('/SecondProtocol/', ['legacy', 'harper-second']);
		strictEqual(ws.protocol, 'harper-second');
		await until(() => ws.received.length > 0, 'the resource to report its protocol');
		deepStrictEqual(JSON.parse(ws.received[0].toString()), { protocol: 'harper-second' });
	});

	test('closes without the message when a resource fails with an error not written for the client', async () => {
		const ws = await open('/Failing/', []);
		deepStrictEqual(await ws.closed, { code: 1011, reason: 'Error: Internal Server Error' });
	});

	test('closes with the message of an error that sets expose', async () => {
		const ws = await open('/FailingForClient/', []);
		deepStrictEqual(await ws.closed, { code: 1011, reason: 'Error: No such widget' });
	});

	test('answers the first offered token when none is registered', async () => {
		const ws = await open('/Protocol/', ['other', 'another']);
		strictEqual(ws.protocol, 'other');
		await until(() => ws.received.length > 0, 'the resource to report its protocol');
		deepStrictEqual(JSON.parse(ws.received[0].toString()), { protocol: null });
	});

	test('connects a client that offers mqtt after another token to MQTT', async () => {
		const ws = await open('/mqtt', ['other', 'mqtt']);
		strictEqual(ws.protocol, 'mqtt');
		const { username, password } = ctx.harper.admin;
		ws.send(
			mqttPacket.generate({
				cmd: 'connect',
				protocolId: 'MQTT',
				protocolVersion: 4,
				clean: true,
				clientId: `subprotocol-${process.pid}`,
				keepalive: 30,
				username,
				password: Buffer.from(password),
			})
		);
		await until(() => ws.received.length > 0, 'the CONNACK');
		const parser = mqttPacket.parser({ protocolVersion: 4 });
		const packets: any[] = [];
		parser.on('packet', (packet) => packets.push(packet));
		parser.parse(ws.received[0]);
		strictEqual(packets[0]?.cmd, 'connack');
		strictEqual(packets[0]?.returnCode, 0);
	});

	test(
		'keeps open a connection whose resource reads every message, through 50,000 sent without waiting',
		{ timeout: 30_000 },
		async () => {
			const ws = await open('/Counted/', []);
			await until(() => ws.received.length > 0, 'the resource to start');
			const total = 50_000;
			for (let i = 0; i < total; i++) ws.send(JSON.stringify({ sequence: i }));
			ws.send(JSON.stringify({ done: true }));
			await until(() => ws.received.length > 1 || ws.readyState !== WebSocket.OPEN, 'the count', 20_000);
			strictEqual(ws.readyState, WebSocket.OPEN);
			deepStrictEqual(JSON.parse(ws.received[1].toString()), { count: total });
		}
	);

	test('closes a connection whose resource leaves more than the limit unread', { timeout: 30_000 }, async () => {
		const ws = await open('/Unread/', []);
		// accepted: the resource has started, so the burst meets the unread limit, not the one before acceptance
		await until(() => ws.received.length > 0, 'the resource to start');
		for (let i = 0; i <= 17000; i++) ws.send(JSON.stringify({ sequence: i }));
		const { code, reason } = await ws.closed;
		strictEqual(code, MESSAGE_TOO_BIG);
		strictEqual(reason, 'Too much data was sent that the server has not read');
	});
});
