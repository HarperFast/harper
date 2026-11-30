import { after, before, suite, test } from 'node:test';
import { deepStrictEqual, ok } from 'node:assert';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import mqtt from 'mqtt';
import {
	createHarperContext,
	DEFAULT_ADMIN_PASSWORD,
	DEFAULT_ADMIN_USERNAME,
	getNextAvailableLoopbackAddress,
	killHarper,
	sendOperation,
	startHarper,
	teardownHarper,
	type HarperTestContext,
} from '@harperfast/integration-testing';

const script = process.env.HARPER_INTEGRATION_TEST_INSTALL_SCRIPT;
const hasReplication = script && existsSync(resolve(dirname(script), '../replication/replicator.js'));
const fixture = resolve(import.meta.dirname, 'will-authorization');
const options = (hostname: string) => ({
	config: {
		threads: { count: 2 },
		replication: { port: hostname + ':9932', securePort: null, databases: '*' },
		http: { securePort: null },
		operationsApi: { network: { securePort: null } },
		mqtt: { requireAuthentication: false },
	},
	env: {},
});

async function startNode(ctx: HarperTestContext) {
	const dataRootDir = await mkdtemp(
		join(process.env.HARPER_INTEGRATION_TEST_INSTALL_PARENT_DIR || tmpdir(), 'mqtt-will-node-')
	);
	const hostname = await getNextAvailableLoopbackAddress();
	ctx.harper = { dataRootDir, hostname };
	await cp(fixture, join(dataRootDir, 'components/will-authorization'), { recursive: true });
	await startHarper(ctx, options(hostname));
}

async function until(check: () => boolean | Promise<boolean>, message: string) {
	const end = Date.now() + 15_000;
	while (!(await check())) {
		ok(Date.now() < end, message);
		await delay(50);
	}
}

suite('MQTT wills across two replication peers', { skip: !hasReplication || process.platform === 'win32' }, () => {
	const a = createHarperContext('mqtt-will-A');
	const b = createHarperContext('mqtt-will-B');
	const connect = (hostname: string, clientId: string, value?: number, retain = false, willDelayInterval = 0) =>
		mqtt.connectAsync(`mqtt://${hostname}:1883`, {
			username: DEFAULT_ADMIN_USERNAME,
			password: DEFAULT_ADMIN_PASSWORD,
			protocolVersion: 5,
			reconnectPeriod: 0,
			connectTimeout: 10_000,
			clientId,
			will:
				value === undefined
					? undefined
					: {
							topic: 'WillTopic/' + clientId,
							payload: Buffer.from(JSON.stringify({ value })),
							qos: 1,
							properties: { willDelayInterval },
							retain,
						},
		});

	before(
		async () => {
			await startNode(a);
			await startNode(b);
			const result = await sendOperation(a.harper, {
				operation: 'add_node',
				url: 'ws://' + b.harper.hostname + ':9932',
				retain_authorization: true,
				authorization: { username: DEFAULT_ADMIN_USERNAME, password: DEFAULT_ADMIN_PASSWORD },
			});
			ok(!result.error, String(result.error));
			const probe = '/WillTopic/replication-ready';
			ok(
				(
					await fetch(a.harper.httpURL + probe, {
						method: 'PUT',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({ value: 1 }),
					})
				).ok
			);
			await until(async () => (await fetch(b.harper.httpURL + probe)).ok, 'peer received the readiness write');
		},
		{ timeout: 120_000 }
	);
	after(async () => {
		await Promise.all([teardownHarper(a), teardownHarper(b)]);
	});

	for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
		test(`${signal} preserves peer failover ordering and the replacement wills`, { timeout: 120_000 }, async () => {
			const watcher = await connect(b.harper.hostname, 'watch-' + signal);
			const seen = new Map<string, number[]>();
			const ids = ['transient-' + signal, 'retained-' + signal];
			for (const id of ids) seen.set(id, []);
			watcher.on('message', (topic, bytes) =>
				seen.get(topic.slice('WillTopic/'.length))?.push(JSON.parse(bytes.toString()).value)
			);
			await watcher.subscribeAsync('WillTopic/+', { qos: 1 });
			const { dataRootDir, hostname } = a.harper;
			const devices = await Promise.all(
				ids.map((id, i) => connect(hostname, id, 1, Boolean(i), signal === 'SIGTERM' ? (i ? 86400 : 1) : 0))
			);
			for (const [i, device] of devices.entries())
				await device.publishAsync('WillTopic/' + ids[i], JSON.stringify({ value: 10 }), { qos: 1, retain: Boolean(i) });
			await until(() => ids.every((id) => seen.get(id).includes(10)), 'initial online reached the peer');
			const stopStarted = Date.now();
			const returning = devices.map(async (device, i) => {
				await once(device, 'close');
				if (signal === 'SIGTERM' && i === 0) ok(Date.now() - stopStarted >= 1000, 'one-second will delay elapsed');
				const next = await connect(b.harper.hostname, ids[i], 2, Boolean(i));
				await next.publishAsync('WillTopic/' + ids[i], JSON.stringify({ value: 20 }), { qos: 1, retain: Boolean(i) });
				return next;
			});
			const failover = Promise.all(returning);
			failover.catch(() => {});
			a.harper.process.kill(signal);
			const replacements = await failover;
			await killHarper(a, { graceMs: signal === 'SIGKILL' ? 0 : 12_000 });
			a.harper = { dataRootDir, hostname };
			await startHarper(a, options(hostname));
			await until(async () => {
				const rows = await sendOperation(a.harper, {
					operation: 'search_by_value',
					database: 'system',
					table: 'hdb_session_will',
					search_attribute: 'id',
					search_value: '*',
					get_attributes: ['id'],
				});
				return Array.isArray(rows) && !rows.some((row) => ids.includes(row.id[0]));
			}, 'A settled its old rows');
			const expected = signal === 'SIGTERM' ? [10, 1, 20] : [10, 20];
			for (const id of ids) deepStrictEqual(seen.get(id), expected);
			for (const device of replacements) device.stream.destroy();
			await until(() => ids.every((id) => seen.get(id).includes(2)), 'replacement wills survived A restarting');
			for (const id of ids) deepStrictEqual(seen.get(id), [...expected, 2]);
			await watcher.endAsync();
		});
	}
});
