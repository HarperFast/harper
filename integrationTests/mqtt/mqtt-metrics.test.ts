/**
 * MQTT refusal reasons and delivery-health analytics (harper#5206, harper#5207), read back with
 * `get_analytics` from a running Harper that aggregates every second: a client with an untrusted certificate, a wrong
 * password and an `authorizeClient` denial each count once under their own `mqtt-refused` reason; a
 * client that stops sending is disconnected as `keepalive-timeout`; a worker restart counts each live
 * connection as a `shutdown` disconnect; a consumer that stops reading raises `mqtt-backpressure` and
 * the `mqtt-backlog` gauge.
 *
 * The MQTT TLS port requires a client certificate, so every accepted client presents one issued by the
 * test CA, whose CN names the admin user.
 *
 * Run:
 *   npm run test:integration -- "integrationTests/mqtt/mqtt-metrics.test.ts"
 */
import { suite, test, before, after } from 'node:test';
import { ok, strictEqual } from 'node:assert';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import mqtt, { type IClientOptions } from 'mqtt';
import mqttPacket from 'mqtt-packet';

import { setupHarperWithFixture, teardownHarper, type ContextWithHarper } from '@harperfast/integration-testing';
import { createApiClient } from '../apiTests/utils/client.mjs';
import {
	CLIENT_AUTH_OID,
	certToPem,
	createCertificate,
	generateEd25519KeyPair,
	makeExtKeyUsageExt,
} from '../utils/security/certGenUtils.ts';

const FIXTURE_PATH = resolve(import.meta.dirname, 'mqtt-metrics');
const MQTTS_PORT = 8883;
const AGGREGATE_PERIOD_SECONDS = 1;
// the skip every sibling MQTT suite carries
const skipSuite = process.env.HARPER_RUNTIME === 'bun' || process.platform === 'win32';

type ClientTls = { key: string; cert: string; ca: string };
type RawClient = { socket: TLSSocket; packets: any[]; closed: boolean };

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return true;
		await sleep(100);
	}
	return predicate();
}

suite('MQTT refusal and delivery-health analytics', { skip: skipSuite }, (ctx: ContextWithHarper) => {
	let client: ReturnType<typeof createApiClient>;
	let certsPath = '';
	let trusted: ClientTls;
	let untrusted: ClientTls;
	const rawClients: RawClient[] = [];

	async function leafCertificate(issuerName: string, issuerKey: CryptoKey, serialNumber: number, cn: string) {
		const keys = await generateEd25519KeyPair();
		const cert = await createCertificate({
			serialNumber,
			subject: { CN: cn },
			issuer: { CN: issuerName },
			validDays: 2,
			issuerKey,
			subjectPublicKey: keys.publicKey,
			extensions: [makeExtKeyUsageExt([CLIENT_AUTH_OID])],
		});
		return { key: keys.privateKeyPem, cert: certToPem(cert) };
	}

	before(async () => {
		certsPath = await mkdtemp(join(tmpdir(), 'harper-mqtt-metrics-'));
		const caKeys = await generateEd25519KeyPair();
		const ca = await createCertificate({
			serialNumber: 1,
			subject: { CN: 'mqtt metrics test CA' },
			issuer: { CN: 'mqtt metrics test CA' },
			validDays: 2,
			issuerKey: caKeys.privateKey,
			subjectPublicKey: caKeys.publicKey,
			isCA: true,
		});
		const caPath = join(certsPath, 'ca.pem');
		await writeFile(caPath, certToPem(ca));
		// a CA Harper was not configured with signs the untrusted leaf
		const strangerKeys = await generateEd25519KeyPair();

		await setupHarperWithFixture(ctx, FIXTURE_PATH, {
			config: {
				// No securePort: the harness binds it on this node's own address. A bare port binds every interface,
				// where it answers other suites' nodes' addresses on 8883 too, and the harness refuses to start them.
				mqtt: { network: { mtls: { user: 'CN', required: true } } },
				analytics: { aggregatePeriod: AGGREGATE_PERIOD_SECONDS },
				tls: { certificateAuthority: caPath },
				authentication: { authorizeLocal: false },
			},
		});
		client = createApiClient(ctx.harper);
		trusted = {
			...(await leafCertificate('mqtt metrics test CA', caKeys.privateKey, 2, ctx.harper.admin.username)),
			ca: certToPem(ca),
		};
		untrusted = {
			...(await leafCertificate('stranger CA', strangerKeys.privateKey, 3, 'stranger')),
			ca: certToPem(ca),
		};
	});

	after(async () => {
		for (const raw of rawClients) raw.socket.destroy();
		await teardownHarper(ctx);
		await rm(certsPath, { recursive: true, force: true, maxRetries: 3 });
	});

	/** The aggregate rows of `metric` stored at or after `since` (ms since epoch); each holds one period's reports. */
	async function rowsSince(since: number, metric: string): Promise<any[]> {
		const response = await client.req().send({ operation: 'get_analytics', metric, start_time: since }).expect(200);
		return response.body;
	}
	async function counted(since: number, metric: string, path?: string, method?: string): Promise<number> {
		let total = 0;
		for (const row of await rowsSince(since, metric))
			if (row.path === path && row.method === method) total += row.count;
		return total;
	}
	/**
	 * A time from which aggregate rows hold only later activity. A row is stored at its cycle, after what it counts,
	 * and a cycle takes one period, so this waits for more cycles than periods can be waiting here.
	 */
	async function quietSince(): Promise<number> {
		const reported = Date.now() + 2_000 * AGGREGATE_PERIOD_SECONDS;
		ok(
			await waitFor(async () => (await rowsSince(reported, 'resource-usage')).length >= 3),
			'no aggregation cycles took the earlier activity'
		);
		return Date.now();
	}
	/** Waits for the count to reach `expected`, then for a period aggregated wholly after that, so a late duplicate would be seen. */
	async function assertCount(since: number, expected: number, metric: string, path?: string, method?: string) {
		await waitFor(async () => (await counted(since, metric, path, method)) >= expected);
		const reachedAt = Date.now();
		ok(
			await waitFor(
				async () => (await rowsSince(reachedAt + 2_000 * AGGREGATE_PERIOD_SECONDS, 'resource-usage')).length > 0
			),
			'no aggregation cycle after the count was reached'
		);
		strictEqual(await counted(since, metric, path, method), expected, `${metric} ${path ?? ''} ${method ?? ''}`);
	}

	function mqttOptions(overrides: Partial<IClientOptions>): IClientOptions {
		return {
			protocolVersion: 5,
			reconnectPeriod: 0,
			connectTimeout: 10_000,
			clean: true,
			rejectUnauthorized: false, // Harper serves its own self-signed certificate
			...trusted,
			...overrides,
		};
	}
	/** Resolves with the error a refused or failed connection ends in. */
	function refused(overrides: Partial<IClientOptions>): Promise<any> {
		return new Promise((resolveRefusal, reject) => {
			const mqttClient = mqtt.connect(`mqtts://${ctx.harper.hostname}:${MQTTS_PORT}`, mqttOptions(overrides));
			const settle = (error?: any) => {
				mqttClient.end(true);
				if (error) resolveRefusal(error);
				else reject(new Error('expected the connection to be refused'));
			};
			mqttClient.once('connect', () => settle());
			mqttClient.once('error', settle);
			mqttClient.once('close', () => settle(new Error('closed')));
		});
	}

	/** A TLS connection driven packet by packet, so the test decides what it sends, reads and acknowledges. */
	async function rawConnect(clientId: string, connect: Record<string, any> = {}): Promise<RawClient> {
		const socket = tlsConnect({
			host: ctx.harper.hostname,
			port: MQTTS_PORT,
			rejectUnauthorized: false,
			...trusted,
		});
		const parser = mqttPacket.parser({ protocolVersion: 4 });
		const raw: RawClient = { socket, packets: [], closed: false };
		rawClients.push(raw);
		parser.on('packet', (packet) => raw.packets.push(packet));
		socket.on('data', (data: Buffer) => parser.parse(data));
		socket.on('close', () => (raw.closed = true));
		socket.on('error', () => {});
		socket.write(
			mqttPacket.generate({
				cmd: 'connect',
				protocolId: 'MQTT',
				protocolVersion: 4,
				clientId,
				clean: true,
				...connect,
			} as any)
		);
		ok(await waitFor(() => raw.packets.some((packet) => packet.cmd === 'connack')), `no CONNACK for ${clientId}`);
		strictEqual(raw.packets.find((packet) => packet.cmd === 'connack').returnCode, 0);
		return raw;
	}
	async function closeAll() {
		for (const raw of rawClients) raw.socket.destroy();
		await waitFor(() => rawClients.every((raw) => raw.closed));
		rawClients.length = 0;
	}

	test("MQTTS is configured on this node's own address, not every interface", async () => {
		const { body } = await client.req().send({ operation: 'get_configuration' }).expect(200);
		strictEqual(body.mqtt.network.securePort, `${ctx.harper.hostname}:${MQTTS_PORT}`);
	});

	test('each refused connection counts once under its own reason', async () => {
		const since = await quietSince();
		await refused({ ...untrusted });
		const wrongPassword = await refused({ username: ctx.harper.admin.username, password: 'wrong password' });
		strictEqual(wrongPassword.code, 0x86);
		const denied = await refused({ clientId: 'denied-metrics' });
		strictEqual(denied.code, 0x87);
		await assertCount(since, 1, 'mqtt-refused', 'certificate-untrusted', 'connect');
		await assertCount(since, 1, 'mqtt-refused', 'bad-credentials', 'connect');
		await assertCount(since, 1, 'mqtt-refused', 'not-authorized', 'connect');
		strictEqual(
			await counted(since, 'mqtt-disconnect', 'connection-lost'),
			0,
			'a refusal also counted as a disconnect'
		);
	});

	test('a client that stops sending is disconnected as a keepalive timeout', async () => {
		const since = await quietSince();
		const quiet = await rawConnect('quiet', { keepalive: 1 });
		ok(await waitFor(() => quiet.closed, 6_000), 'the server kept a client that sent nothing past 1.5 keepalives');
		await assertCount(since, 1, 'mqtt-disconnect', 'keepalive-timeout');
		await closeAll();
	});

	test('a consumer that stops reading raises the backpressure count and the backlog gauge', async () => {
		const since = await quietSince();
		const slow = await rawConnect('slow-consumer', { clean: false });
		slow.socket.write(
			mqttPacket.generate({ cmd: 'subscribe', messageId: 1, subscriptions: [{ topic: 'MetricsFeed/big', qos: 1 }] })
		);
		ok(await waitFor(() => slow.packets.some((packet) => packet.cmd === 'suback')), 'no SUBACK');
		slow.socket.pause();
		const filler = 'x'.repeat(256 * 1024);
		for (let i = 0; i < 64; i++) {
			await client
				.req()
				.send({
					operation: 'upsert',
					database: 'data',
					table: 'MetricsFeed',
					records: [{ id: 'big', value: `${i}${filler}` }],
				})
				.expect(200);
		}
		ok(await waitFor(async () => (await counted(since, 'mqtt-backpressure')) > 0), 'no delivery found the socket full');
		ok(
			await waitFor(async () =>
				(await rowsSince(since, 'mqtt-backlog')).some((row) => row.unacknowledged > 0 || row.waitingOnDrain > 0)
			),
			'the backlog gauge never rose'
		);
		await closeAll();
	});

	test('a worker restart counts each live connection as a shutdown disconnect', async () => {
		await closeAll();
		const since = await quietSince();
		await rawConnect('shutdown-a');
		await rawConnect('shutdown-b');
		await client.req().send({ operation: 'restart_service', service: 'http_workers' }).expect(200);
		ok(await waitFor(() => rawClients.every((raw) => raw.closed), 30_000), 'the restart left a connection open');
		await assertCount(since, 2, 'mqtt-disconnect', 'shutdown');
		rawClients.length = 0;
	});
});
