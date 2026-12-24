/**
 * harper#5208
 *
 * Run:
 *   npm run test:integration -- "integrationTests/mqtt/shutdown-disconnect-window.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { once } from 'node:events';
import { connect as netConnect, type Socket } from 'node:net';
import { resolve } from 'node:path';

import mqttPacket from 'mqtt-packet';

import {
	sendOperation,
	setupHarperWithFixture,
	teardownHarper,
	type ContextWithHarper,
} from '@harperfast/integration-testing';
import { waitFor } from '../../unitTests/waitFor.js';

const FIXTURE_PATH = resolve(import.meta.dirname, 'will-authorization');
const WINDOW_MS = 3000;
const CLIENTS = 24;
const SERVER_SHUTTING_DOWN = 0x8b;
const SERVER_UNAVAILABLE = 0x88;
// the skip every sibling MQTT suite carries; Windows delivers no SIGTERM either
const skipSuite = process.env.HARPER_RUNTIME === 'bun' || process.platform === 'win32';

type Client = { socket: Socket; protocolVersion: 4 | 5; packets: any[]; closedAt?: number; error?: string };

function openClient(ctx: ContextWithHarper, clientId: string, protocolVersion: 4 | 5, will?: object): Client {
	const socket = netConnect(1883, ctx.harper.hostname);
	const client: Client = { socket, protocolVersion, packets: [] };
	const parser = mqttPacket.parser({ protocolVersion });
	parser.on('packet', (packet) => client.packets.push(packet));
	socket.on('data', (data) => parser.parse(data));
	socket.on('error', (error: NodeJS.ErrnoException) => (client.error = error.code));
	socket.on('close', () => (client.closedAt = performance.now()));
	socket.write(
		mqttPacket.generate(
			{ cmd: 'connect', protocolId: 'MQTT', protocolVersion, clientId, clean: true, keepalive: 0, will } as any,
			{ protocolVersion }
		)
	);
	return client;
}
const received = (client: Client, cmd: string) => client.packets.find((packet) => packet.cmd === cmd);

async function connect(...args: Parameters<typeof openClient>): Promise<Client> {
	const client = openClient(...args);
	ok(await waitFor(() => received(client, 'connack') || client.closedAt, 10_000), 'no CONNACK');
	const connack = received(client, 'connack');
	strictEqual(connack?.reasonCode ?? connack?.returnCode, 0, `${args[1]} was refused`);
	return client;
}

async function connectFleet(ctx: ContextWithHarper): Promise<Client[]> {
	const will = {
		topic: 'WillTopic/fleet',
		payload: Buffer.from('{"value":1}'),
		qos: 1,
		retain: false,
		// a window that opened before the will was published would close a third of the fleet without it
		properties: { willDelayInterval: 1 },
	};
	const fleet = await Promise.all(
		Array.from({ length: CLIENTS }, (_, index) =>
			connect(ctx, `fleet-${index}`, index % 2 ? 4 : 5, index === CLIENTS - 2 ? will : undefined)
		)
	);
	for (const { socket, protocolVersion } of fleet)
		socket.write(
			mqttPacket.generate(
				{ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: will.topic, qos: 0 }] },
				{ protocolVersion }
			)
		);
	ok(await waitFor(() => fleet.every((client) => received(client, 'suback')), 10_000), 'no SUBACK');
	return fleet;
}

/** `deliveryMs`: how long after its publication a will may take to reach every subscriber. */
function assertWillAndNotices(fleet: Client[], deliveryMs: number) {
	const first = Math.min(...fleet.map(({ closedAt }) => closedAt!));
	for (const client of fleet) {
		if (client.closedAt! > first + deliveryMs)
			ok(received(client, 'publish'), `a client closed ${Math.round(client.closedAt! - first)} ms in missed the will`);
		deepStrictEqual(
			client.packets.filter(({ cmd }) => cmd === 'disconnect').map(({ reasonCode }) => reasonCode),
			client.protocolVersion === 5 ? [SERVER_SHUTTING_DOWN] : []
		);
		if (client.protocolVersion === 5) strictEqual(client.packets.at(-1).cmd, 'disconnect');
	}
}

function assertSpread(fleet: Client[]) {
	const closes = fleet.map(({ closedAt }) => closedAt!).sort((a, b) => a - b);
	const [first] = closes;
	const share = WINDOW_MS / CLIENTS;
	closes.forEach((at, index) =>
		// the first close lands anywhere in its own share, and a client can see a close late
		ok(at - first >= (index - 1) * share - 100, `close ${index} came ${Math.round(at - first)} ms after the first`)
	);
	const span = closes.at(-1)! - first;
	ok(span <= WINDOW_MS + 1000, `the closes took ${Math.round(span)} ms`);
	const inOneTick = Math.max(...closes.map((at) => closes.filter((other) => other >= at && other < at + 100).length));
	ok(inOneTick <= CLIENTS / 2, `${inOneTick} of ${CLIENTS} clients were closed within 100 ms`);
}

suite('MQTT disconnect window on a worker restart', { skip: skipSuite }, (ctx: ContextWithHarper) => {
	before(() =>
		setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: {
				threads: { count: 1 },
				analytics: { aggregatePeriod: 1 },
				mqtt: { requireAuthentication: false, shutdownDisconnectWindow: WINDOW_MS },
			},
			env: {},
		})
	);
	after(() => teardownHarper(ctx));

	const analytics = (metric: string, since: number): Promise<any[]> =>
		sendOperation(ctx.harper, { operation: 'get_analytics', metric, start_time: since });
	async function shutdownDisconnects(since: number): Promise<number> {
		const rows = await analytics('mqtt-disconnect', since);
		return rows.filter(({ path }) => path === 'shutdown').reduce((total, { count }) => total + count, 0);
	}

	test('spreads the closes and counts each client as a shutdown disconnect', async () => {
		const since = Date.now();
		const fleet = await connectFleet(ctx);
		await sendOperation(ctx.harper, { operation: 'restart_service', service: 'http_workers' });
		ok(await waitFor(() => fleet.every(({ closedAt }) => closedAt), 60_000), 'the restart left a client connected');
		assertSpread(fleet);
		assertWillAndNotices(fleet, 100);
		ok(await waitFor(async () => (await shutdownDisconnects(since)) >= CLIENTS, 15_000, 250), 'missing disconnects');
		// a duplicate would land in a later aggregate
		const counted = Date.now();
		ok(await waitFor(async () => (await analytics('resource-usage', counted + 2000)).length > 0, 15_000, 250));
		strictEqual(await shutdownDisconnects(since), CLIENTS);
	});
});

suite('MQTT disconnect window on a process stop', { skip: skipSuite }, (ctx: ContextWithHarper) => {
	before(() =>
		setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: {
				threads: { count: 2, shutdownTimeout: 30_000 },
				mqtt: { requireAuthentication: false, shutdownDisconnectWindow: WINDOW_MS },
			},
			env: {},
		})
	);
	after(() => teardownHarper(ctx));

	test('spreads the closes, admits no client meanwhile, and exits cleanly', async () => {
		const fleet = await connectFleet(ctx);
		const { process: harperProcess } = ctx.harper;
		const exited = once(harperProcess, 'exit', { signal: AbortSignal.timeout(60_000) });
		const signalledAt = performance.now();
		harperProcess.kill('SIGTERM');
		ok(await waitFor(() => fleet.some(({ closedAt }) => closedAt), 20_000), 'no client was disconnected');
		const late = openClient(ctx, 'late', 5);
		ok(await waitFor(() => late.closedAt, 5000), 'a new connection was left open');
		const refusal = received(late, 'connack')?.reasonCode;
		ok(refusal === undefined || refusal === SERVER_UNAVAILABLE, `CONNACK ${refusal}`);
		ok(
			fleet.some(({ closedAt }) => !closedAt),
			'precondition: the window was still open'
		);

		ok(await waitFor(() => fleet.every(({ closedAt }) => closedAt), 30_000), 'the stop left a client connected');
		// each worker spreads its own clients over the same window, so shares are per worker
		const closes = fleet.map(({ closedAt }) => closedAt! - signalledAt).sort((a, b) => a - b);
		const perSixth = Array.from(
			{ length: 6 },
			(_, sixth) => closes.filter((at) => Math.floor(((at - closes[0]) / WINDOW_MS) * 6) === sixth).length
		);
		ok(perSixth.filter((count) => count > 0).length >= 4, `closes per sixth of the window: ${perSixth}`);
		ok(Math.max(...perSixth) <= CLIENTS / 2, `closes per sixth of the window: ${perSixth}`);
		ok(closes.at(-1)! <= 5000 + WINDOW_MS + 1000, `the last close came ${Math.round(closes.at(-1)!)} ms in`);
		assertWillAndNotices(fleet, 500); // on Linux both workers accept, so it crosses between them
		const [code, signal] = await exited;
		deepStrictEqual({ code, signal }, { code: 0, signal: null });
		// a shutdown cut off at the timeout exits 0 too
		ok(performance.now() - signalledAt < 20_000, 'the shutdown ran into threads.shutdownTimeout');
	});
});
